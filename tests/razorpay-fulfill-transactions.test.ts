import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderDocument } from "@/lib/models/Order";
import {
  aggregateAndSortOrderItems,
  applyCapturedRazorpayPayment,
  RazorpayDuplicatePaymentRecordedError,
  recordRazorpayFailure,
} from "@/lib/payments/razorpay/fulfill";

type Obj = Record<string, unknown>;

type FakeOrder = {
  _id: string;
  orderNumber: string;
  sessionId: string;
  customer: { name: string; email: string; phone: string };
  items: { productId: string; name: string; image: string; unitPrice: number; quantity: number }[];
  subtotal: number;
  deliveryCharge: number;
  currency: string;
  status: "pending_payment" | "paid" | "failed" | "cancelled";
  fulfillmentStatus:
    | "awaiting_payment"
    | "confirmed"
    | "packed"
    | "shipped"
    | "delivered"
    | "cancelled"
    | "refund_pending";
  payment: {
    provider: string;
    demoRef: string;
    gatewayPaymentId?: string;
    paidAt?: Date;
    verifiedAt?: Date;
    lastStatusCode?: string;
    lastStatusMessage?: string;
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    razorpayAmount?: number;
    stockDeducted?: boolean;
    refundRequired?: boolean;
  };
};

type FakeProduct = { _id: string; name: string; stock: number };
type FakeCart = { sessionId: string; items: { productId: string; quantity: number }[] };

type DbState = {
  orders: FakeOrder[];
  products: FakeProduct[];
  carts: FakeCart[];
};

type TxSession = {
  __txState: DbState | null;
  withTransaction: (fn: () => Promise<void>) => Promise<void>;
  endSession: () => Promise<void>;
};

// ---- hoisted mocks ---------------------------------------------------------
const {
  connectDBMock,
  orderModel,
  productModel,
  cartModel,
  duplicatePaymentModel,
  notifyOrderPaid,
} = vi.hoisted(() => ({
  connectDBMock: vi.fn(),
  orderModel: {
    findById: vi.fn(),
    findOneAndUpdate: vi.fn(),
    updateOne: vi.fn(),
  },
  productModel: {
    findById: vi.fn(),
    updateOne: vi.fn(),
  },
  cartModel: {
    findOneAndUpdate: vi.fn(),
  },
  duplicatePaymentModel: {
    updateOne: vi.fn(),
  },
  notifyOrderPaid: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ connectDB: () => connectDBMock() }));
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
vi.mock("@/lib/models/Product", () => ({ Product: productModel }));
vi.mock("@/lib/models/Cart", () => ({ Cart: cartModel }));
vi.mock("@/lib/models/RazorpayDuplicatePayment", () => ({
  RazorpayDuplicatePayment: duplicatePaymentModel,
}));
vi.mock("@/lib/email/order-notifications", () => ({ notifyOrderPaid }));

// ---- transaction-aware in-memory MongoDB engine ----------------------------
function getPath(obj: Obj, path: string): unknown {
  return path.split(".").reduce<unknown>((cur, k) => (cur as Obj | undefined)?.[k], obj);
}

function setPath(obj: Obj, path: string, value: unknown) {
  const parts = path.split(".");
  let cur = obj;
  for (const k of parts.slice(0, -1)) {
    if (cur[k] == null || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k] as Obj;
  }
  cur[parts[parts.length - 1]] = value;
}

function matchesFilter(doc: Obj, filter: Obj): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    const val = getPath(doc, k);
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      const c = cond as Obj;
      if ("$in" in c) return Array.isArray(c.$in) && c.$in.includes(val);
      if ("$ne" in c) return val !== c.$ne;
      if ("$gte" in c) return typeof val === "number" && val >= (c.$gte as number);
    }
    return val === cond;
  });
}

function applyUpdate(doc: Obj, update: Obj) {
  for (const [k, v] of Object.entries((update.$set ?? {}) as Obj)) {
    setPath(doc, k, structuredClone(v));
  }
  for (const [k, v] of Object.entries((update.$inc ?? {}) as Obj)) {
    const prev = (getPath(doc, k) as number | undefined) ?? 0;
    setPath(doc, k, prev + (v as number));
  }
}

/**
 * Installs a transaction-aware in-memory DB:
 * - Transactions serialize via an async mutex and operate on a deep snapshot.
 * - On normal completion, the snapshot atomically replaces the committed state.
 * - On any thrown error, the snapshot is discarded (genuine rollback).
 */
function installTransactionalDb(
  initial: DbState,
  hooks: {
    onStartTransaction?: () => void;
    onProductUpdate?: (filter: Obj, callIndex: number) => void;
    onCartUpdate?: (filter: Obj) => void;
  } = {},
) {
  const committed: DbState = structuredClone(initial);
  let txChain = Promise.resolve();
  let productUpdateCalls = 0;

  const stateFor = (opts?: { session?: TxSession }): DbState =>
    opts?.session?.__txState ?? committed;

  connectDBMock.mockImplementation(async () => ({
    startSession: async (): Promise<TxSession> => {
      const session: TxSession = {
        __txState: null,
        withTransaction: async (fn: () => Promise<void>) => {
          let release!: () => void;
          const prev = txChain;
          txChain = new Promise<void>((r) => {
            release = r;
          });
          await prev;
          try {
            hooks.onStartTransaction?.();
            // Take an isolated snapshot for this transaction.
            session.__txState = structuredClone(committed);
            await fn();
            // Atomic commit: copy working snapshot back to committed state.
            committed.orders = session.__txState.orders;
            committed.products = session.__txState.products;
            committed.carts = session.__txState.carts;
          } finally {
            // If fn threw, working snapshot is discarded -> full rollback.
            session.__txState = null;
            release();
          }
        },
        endSession: async () => undefined,
      };
      return session;
    },
  }));

  orderModel.findById.mockImplementation(
    async (id: string, _proj?: unknown, opts?: { session?: TxSession }) => {
      const db = stateFor(opts);
      const found = db.orders.find((o) => o._id === String(id));
      return found ? structuredClone(found) : null;
    },
  );

  orderModel.findOneAndUpdate.mockImplementation(
    async (filter: Obj, update: Obj, opts?: { session?: TxSession }) => {
      const db = stateFor(opts);
      const found = db.orders.find((o) => matchesFilter(o as unknown as Obj, filter));
      if (!found) return null;
      applyUpdate(found as unknown as Obj, update);
      return structuredClone(found);
    },
  );

  orderModel.updateOne.mockImplementation(
    async (filter: Obj, update: Obj, opts?: { session?: TxSession }) => {
      const db = stateFor(opts);
      const found = db.orders.find((o) => matchesFilter(o as unknown as Obj, filter));
      if (!found) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(found as unknown as Obj, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  );

  productModel.updateOne.mockImplementation(
    async (filter: Obj, update: Obj, opts?: { session?: TxSession }) => {
      productUpdateCalls++;
      hooks.onProductUpdate?.(filter, productUpdateCalls);
      const db = stateFor(opts);
      const found = db.products.find((p) => matchesFilter(p as unknown as Obj, filter));
      if (!found) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(found as unknown as Obj, update);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  );

  cartModel.findOneAndUpdate.mockImplementation(
    async (filter: Obj, update: Obj, opts?: { session?: TxSession }) => {
      hooks.onCartUpdate?.(filter);
      const db = stateFor(opts);
      const found = db.carts.find((c) => matchesFilter(c as unknown as Obj, filter));
      if (!found) return null;
      applyUpdate(found as unknown as Obj, update);
      return structuredClone(found);
    },
  );

  return committed;
}

const PROD_A = "65f00000000000000000000a";
const PROD_B = "65f00000000000000000000b";
const ORDER_1 = "65f000000000000000000101";
const ORDER_2 = "65f000000000000000000102";

function makeOrder(over: Partial<FakeOrder> = {}): FakeOrder {
  return {
    _id: ORDER_1,
    orderNumber: "CS-TX-001",
    sessionId: "sess_1",
    customer: { name: "Meera", email: "meera@example.com", phone: "9999999999" },
    items: [
      { productId: PROD_B, name: "Book B", image: "/b.webp", unitPrice: 55, quantity: 1 },
      { productId: PROD_A, name: "Book A", image: "/a.webp", unitPrice: 55, quantity: 2 },
    ],
    subtotal: 165,
    deliveryCharge: 50,
    currency: "INR",
    status: "pending_payment",
    fulfillmentStatus: "awaiting_payment",
    payment: {
      provider: "razorpay",
      demoRef: "",
      razorpayOrderId: "order_TX_1",
      razorpayPaymentId: "",
      razorpayAmount: 21500,
    },
    ...over,
  };
}

function makePayment(over: Partial<{ id: string; order_id: string; amount: number; currency: string; status: string }> = {}) {
  return {
    id: "pay_TX_1",
    order_id: "order_TX_1",
    amount: 21500,
    currency: "INR",
    status: "captured",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  notifyOrderPaid.mockResolvedValue(undefined);
});

describe("Razorpay transactional customer fulfilment", () => {
  it("1. successful multi-product transaction commits order, sorted stock decrements, cart clear, and post-commit email", async () => {
    const updatedProductIds: string[] = [];
    const db = installTransactionalDb(
      {
        orders: [makeOrder()],
        products: [
          { _id: PROD_A, name: "Book A", stock: 5 },
          { _id: PROD_B, name: "Book B", stock: 3 },
        ],
        carts: [{ sessionId: "sess_1", items: [{ productId: PROD_A, quantity: 2 }] }],
      },
      {
        onProductUpdate: (filter) => updatedProductIds.push(String(filter._id)),
      },
    );

    const res = await applyCapturedRazorpayPayment(
      structuredClone(db.orders[0]) as unknown as OrderDocument,
      makePayment(),
    );

    expect(res).toMatchObject({ markedPaid: true, alreadyPaid: false, refundRequired: false });
    // Products were sorted consistently (PROD_A before PROD_B even though order.items had B then A).
    expect(updatedProductIds).toEqual([PROD_A, PROD_B]);
    expect(db.orders[0].status).toBe("paid");
    expect(db.orders[0].fulfillmentStatus).toBe("confirmed");
    expect(db.orders[0].payment.stockDeducted).toBe(true);
    expect(db.orders[0].payment.refundRequired).toBe(false);
    expect(db.orders[0].payment.razorpayPaymentId).toBe("pay_TX_1");
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(3);
    expect(db.products.find((p) => p._id === PROD_B)?.stock).toBe(2);
    expect(db.carts[0].items).toEqual([]);
    expect(notifyOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("2 & 3. insufficient stock on second product rolls back first deduction and records paid + refund_pending", async () => {
    const db = installTransactionalDb({
      orders: [makeOrder()],
      products: [
        { _id: PROD_A, name: "Book A", stock: 5 }, // enough for qty 2
        { _id: PROD_B, name: "Book B", stock: 0 }, // insufficient for qty 1
      ],
      carts: [{ sessionId: "sess_1", items: [{ productId: PROD_A, quantity: 2 }] }],
    });

    const res = await applyCapturedRazorpayPayment(
      structuredClone(db.orders[0]) as unknown as OrderDocument,
      makePayment(),
    );

    expect(res).toMatchObject({ markedPaid: true, alreadyPaid: false, refundRequired: true });
    // Genuine rollback: PROD_A was decremented inside the aborted tx, so committed stock MUST stay 5.
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(5);
    expect(db.products.find((p) => p._id === PROD_B)?.stock).toBe(0);
    // Cart was not cleared because the transaction aborted.
    expect(db.carts[0].items).toHaveLength(1);
    // Captured payment is recorded as paid + refund_pending (never unpaid/failed).
    expect(db.orders[0].status).toBe("paid");
    expect(db.orders[0].fulfillmentStatus).toBe("refund_pending");
    expect(db.orders[0].payment.razorpayPaymentId).toBe("pay_TX_1");
    expect(db.orders[0].payment.gatewayPaymentId).toBe("pay_TX_1");
    expect(db.orders[0].payment.lastStatusCode).toBe("captured_insufficient_stock");
    expect(db.orders[0].payment.stockDeducted).toBe(false);
    expect(db.orders[0].payment.refundRequired).toBe(true);
    expect(db.orders[0].payment.paidAt).toBeInstanceOf(Date);
    expect(db.orders[0].payment.verifiedAt).toBeInstanceOf(Date);
    // Normal confirmation email must NOT be sent for refund_pending orders.
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("4. duplicate webhook/status request on refund_pending is idempotent and does not repeat work", async () => {
    const db = installTransactionalDb({
      orders: [makeOrder()],
      products: [
        { _id: PROD_A, name: "Book A", stock: 5 },
        { _id: PROD_B, name: "Book B", stock: 0 },
      ],
      carts: [{ sessionId: "sess_1", items: [{ productId: PROD_A, quantity: 2 }] }],
    });

    const first = await applyCapturedRazorpayPayment(
      structuredClone(db.orders[0]) as unknown as OrderDocument,
      makePayment(),
    );
    expect(first.refundRequired).toBe(true);

    // Even if stock is later replenished, a duplicate webhook/status check must NOT re-fulfil.
    db.products.find((p) => p._id === PROD_B)!.stock = 10;

    const second = await applyCapturedRazorpayPayment(
      structuredClone(db.orders[0]) as unknown as OrderDocument,
      makePayment(),
    );
    expect(second).toMatchObject({ alreadyPaid: true, markedPaid: false, refundRequired: true });
    expect(db.orders[0].fulfillmentStatus).toBe("refund_pending");
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(5);
    expect(db.products.find((p) => p._id === PROD_B)?.stock).toBe(10);
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("5. two concurrent fulfilment calls for the same order deduct stock, clear cart, and email exactly once", async () => {
    const db = installTransactionalDb({
      orders: [makeOrder()],
      products: [
        { _id: PROD_A, name: "Book A", stock: 5 },
        { _id: PROD_B, name: "Book B", stock: 3 },
      ],
      carts: [{ sessionId: "sess_1", items: [{ productId: PROD_A, quantity: 2 }] }],
    });

    const snapshotA = structuredClone(db.orders[0]) as unknown as OrderDocument;
    const snapshotB = structuredClone(db.orders[0]) as unknown as OrderDocument;

    const [resA, resB] = await Promise.all([
      applyCapturedRazorpayPayment(snapshotA, makePayment()),
      applyCapturedRazorpayPayment(snapshotB, makePayment()),
    ]);

    expect([resA.markedPaid, resB.markedPaid].filter(Boolean)).toHaveLength(1);
    expect([resA.alreadyPaid, resB.alreadyPaid].filter(Boolean)).toHaveLength(1);
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(3);
    expect(db.products.find((p) => p._id === PROD_B)?.stock).toBe(2);
    expect(notifyOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("6. two different orders competing for the final stock unit: one confirms, the other becomes paid + refund_pending", async () => {
    const orderA = makeOrder({
      _id: ORDER_1,
      orderNumber: "CS-RACE-1",
      sessionId: "sess_A",
      items: [{ productId: PROD_A, name: "Book A", image: "/a.webp", unitPrice: 55, quantity: 1 }],
      subtotal: 55,
      deliveryCharge: 50,
      payment: {
        provider: "razorpay",
        demoRef: "",
        razorpayOrderId: "order_RACE_A",
        razorpayAmount: 10500,
      },
    });
    const orderB = makeOrder({
      _id: ORDER_2,
      orderNumber: "CS-RACE-2",
      sessionId: "sess_B",
      items: [{ productId: PROD_A, name: "Book A", image: "/a.webp", unitPrice: 55, quantity: 1 }],
      subtotal: 55,
      deliveryCharge: 50,
      payment: {
        provider: "razorpay",
        demoRef: "",
        razorpayOrderId: "order_RACE_B",
        razorpayAmount: 10500,
      },
    });

    const db = installTransactionalDb({
      orders: [orderA, orderB],
      products: [{ _id: PROD_A, name: "Book A", stock: 1 }], // only 1 unit left
      carts: [
        { sessionId: "sess_A", items: [{ productId: PROD_A, quantity: 1 }] },
        { sessionId: "sess_B", items: [{ productId: PROD_A, quantity: 1 }] },
      ],
    });

    const [resA, resB] = await Promise.all([
      applyCapturedRazorpayPayment(
        structuredClone(orderA) as unknown as OrderDocument,
        makePayment({ id: "pay_A", order_id: "order_RACE_A", amount: 10500 }),
      ),
      applyCapturedRazorpayPayment(
        structuredClone(orderB) as unknown as OrderDocument,
        makePayment({ id: "pay_B", order_id: "order_RACE_B", amount: 10500 }),
      ),
    ]);

    const statuses = [db.orders[0].fulfillmentStatus, db.orders[1].fulfillmentStatus].sort();
    expect(statuses).toEqual(["confirmed", "refund_pending"]);
    expect(db.orders[0].status).toBe("paid");
    expect(db.orders[1].status).toBe("paid");
    expect(db.products[0].stock).toBe(0);
    expect([resA.refundRequired, resB.refundRequired].filter(Boolean)).toHaveLength(1);
    expect(notifyOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("7. transient database error during stock or cart update rolls back completely and propagates", async () => {
    const db = installTransactionalDb(
      {
        orders: [makeOrder()],
        products: [
          { _id: PROD_A, name: "Book A", stock: 5 },
          { _id: PROD_B, name: "Book B", stock: 3 },
        ],
        carts: [{ sessionId: "sess_1", items: [{ productId: PROD_A, quantity: 2 }] }],
      },
      {
        onCartUpdate: () => {
          throw new Error("Transient MongoNetworkError");
        },
      },
    );

    await expect(
      applyCapturedRazorpayPayment(
        structuredClone(db.orders[0]) as unknown as OrderDocument,
        makePayment(),
      ),
    ).rejects.toThrow("Transient MongoNetworkError");

    // Everything must be rolled back so webhook retry can succeed cleanly.
    expect(db.orders[0].status).toBe("pending_payment");
    expect(db.orders[0].fulfillmentStatus).toBe("awaiting_payment");
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(5);
    expect(db.products.find((p) => p._id === PROD_B)?.stock).toBe(3);
    expect(db.carts[0].items).toHaveLength(1);
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("8. duplicate product lines in one order are aggregated before stock check and decrement", async () => {
    const dupOrder = makeOrder({
      items: [
        { productId: PROD_A, name: "Book A", image: "/a.webp", unitPrice: 55, quantity: 2 },
        { productId: PROD_A, name: "Book A", image: "/a.webp", unitPrice: 55, quantity: 3 },
      ],
      subtotal: 275,
      deliveryCharge: 100,
      payment: {
        provider: "razorpay",
        demoRef: "",
        razorpayOrderId: "order_DUP_LINES",
        razorpayAmount: 37500,
      },
    });

    expect(aggregateAndSortOrderItems(dupOrder.items)).toEqual([
      { productId: PROD_A, key: PROD_A, quantity: 5 },
    ]);

    // Stock is 4, which would pass each line individually (2 <= 4 and 3 <= 4) if not aggregated,
    // but fails aggregated total (5 > 4).
    const db = installTransactionalDb({
      orders: [dupOrder],
      products: [{ _id: PROD_A, name: "Book A", stock: 4 }],
      carts: [{ sessionId: "sess_1", items: [{ productId: PROD_A, quantity: 5 }] }],
    });

    const res = await applyCapturedRazorpayPayment(
      structuredClone(dupOrder) as unknown as OrderDocument,
      makePayment({ order_id: "order_DUP_LINES", amount: 37500 }),
    );

    expect(res.refundRequired).toBe(true);
    expect(db.orders[0].status).toBe("paid");
    expect(db.orders[0].fulfillmentStatus).toBe("refund_pending");
    expect(db.products[0].stock).toBe(4); // untouched
  });

  it("9. delayed payment.failed event cannot downgrade paid or refund_pending orders", async () => {
    const db = installTransactionalDb({
      orders: [
        makeOrder({
          _id: ORDER_1,
          status: "paid",
          fulfillmentStatus: "confirmed",
          payment: { provider: "razorpay", demoRef: "", razorpayOrderId: "order_1", razorpayPaymentId: "pay_1" },
        }),
        makeOrder({
          _id: ORDER_2,
          status: "paid",
          fulfillmentStatus: "refund_pending",
          payment: { provider: "razorpay", demoRef: "", razorpayOrderId: "order_2", razorpayPaymentId: "pay_2" },
        }),
      ],
      products: [],
      carts: [],
    });

    const changed1 = await recordRazorpayFailure(
      structuredClone(db.orders[0]) as unknown as OrderDocument,
      makePayment({ order_id: "order_1", status: "failed" }),
    );
    const changed2 = await recordRazorpayFailure(
      structuredClone(db.orders[1]) as unknown as OrderDocument,
      makePayment({ order_id: "order_2", status: "failed" }),
    );

    expect(changed1).toBe(false);
    expect(changed2).toBe(false);
    expect(db.orders[0].status).toBe("paid");
    expect(db.orders[0].fulfillmentStatus).toBe("confirmed");
    expect(db.orders[1].status).toBe("paid");
    expect(db.orders[1].fulfillmentStatus).toBe("refund_pending");
  });

  it("10. confirmation email failure does not undo paid order or cause duplicate stock deduction on retry", async () => {
    notifyOrderPaid.mockRejectedValueOnce(new Error("SMTP connection refused"));
    const db = installTransactionalDb({
      orders: [makeOrder()],
      products: [
        { _id: PROD_A, name: "Book A", stock: 5 },
        { _id: PROD_B, name: "Book B", stock: 3 },
      ],
      carts: [{ sessionId: "sess_1", items: [{ productId: PROD_A, quantity: 2 }] }],
    });

    const first = await applyCapturedRazorpayPayment(
      structuredClone(db.orders[0]) as unknown as OrderDocument,
      makePayment(),
    );
    expect(first).toMatchObject({ markedPaid: true, alreadyPaid: false });
    expect(db.orders[0].status).toBe("paid");
    expect(db.orders[0].fulfillmentStatus).toBe("confirmed");
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(3);

    // Retry must see alreadyPaid and not decrement stock again.
    const second = await applyCapturedRazorpayPayment(
      structuredClone(db.orders[0]) as unknown as OrderDocument,
      makePayment(),
    );
    expect(second).toMatchObject({ alreadyPaid: true, markedPaid: false });
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(3);
  });

  it("11. fails explicitly without unsafe non-transactional fallback when MongoDB transactions are unsupported", async () => {
    const db = installTransactionalDb(
      {
        orders: [makeOrder()],
        products: [
          { _id: PROD_A, name: "Book A", stock: 5 },
          { _id: PROD_B, name: "Book B", stock: 3 },
        ],
        carts: [{ sessionId: "sess_1", items: [{ productId: PROD_A, quantity: 2 }] }],
      },
      {
        onStartTransaction: () => {
          const err = new Error(
            "Transaction numbers are only allowed on a replica set member or mongos",
          ) as Error & { code?: number; codeName?: string };
          err.code = 20;
          err.codeName = "IllegalOperation";
          throw err;
        },
      },
    );

    await expect(
      applyCapturedRazorpayPayment(
        structuredClone(db.orders[0]) as unknown as OrderDocument,
        makePayment(),
      ),
    ).rejects.toThrow("MongoDB transactions are required for payment fulfilment");

    expect(db.orders[0].status).toBe("pending_payment");
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(5);
    expect(db.products.find((p) => p._id === PROD_B)?.stock).toBe(3);
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("12. second distinct captured payment on an already-paid order records a durable duplicate without overwriting original payment ID", async () => {
    duplicatePaymentModel.updateOne.mockResolvedValue({
      matchedCount: 0,
      modifiedCount: 0,
      upsertedCount: 1,
    });
    const db = installTransactionalDb({
      orders: [
        makeOrder({
          status: "paid",
          fulfillmentStatus: "confirmed",
          payment: {
            provider: "razorpay",
            demoRef: "",
            razorpayOrderId: "order_TX_1",
            razorpayPaymentId: "pay_ORIGINAL_1",
            gatewayPaymentId: "pay_ORIGINAL_1",
            razorpayAmount: 21500,
            stockDeducted: true,
            refundRequired: false,
          },
        }),
      ],
      products: [
        { _id: PROD_A, name: "Book A", stock: 3 },
        { _id: PROD_B, name: "Book B", stock: 2 },
      ],
      carts: [],
    });

    await expect(
      applyCapturedRazorpayPayment(
        structuredClone(db.orders[0]) as unknown as OrderDocument,
        makePayment({ id: "pay_SECOND_CHARGE" }),
      ),
    ).rejects.toBeInstanceOf(RazorpayDuplicatePaymentRecordedError);

    expect(duplicatePaymentModel.updateOne).toHaveBeenCalledTimes(1);
    expect(db.orders[0].payment.razorpayPaymentId).toBe("pay_ORIGINAL_1");
    expect(db.orders[0].payment.gatewayPaymentId).toBe("pay_ORIGINAL_1");
    expect(db.products.find((p) => p._id === PROD_A)?.stock).toBe(3);
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });
});
