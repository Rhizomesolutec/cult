import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderDocument } from "@/lib/models/Order";
import {
  commitCreatedRazorpayOrder,
  getOrCreateCustomerRazorpayOrder,
  renewCreateLock,
} from "@/lib/payments/razorpay/create-order-lock";
import {
  buildUpdatedRazorpayHistory,
  getAssociatedRazorpayOrderIds,
  isReusableRazorpayOrder,
  orderHasRazorpayOrderId,
} from "@/lib/payments/razorpay/order-matching";

const hmac = (secret: string, msg: string) =>
  createHmac("sha256", secret).update(msg).digest("hex");

type Obj = Record<string, unknown>;
type HistoryItem = {
  razorpayOrderId: string;
  amount: number;
  currency: string;
  createdAt?: Date;
};

type FakeOrderDoc = {
  _id: string;
  orderNumber: string;
  sessionId: string;
  customer: { name: string; email: string; phone: string };
  items: { productId: string; name: string; image: string; unitPrice: number; quantity: number }[];
  subtotal: number;
  deliveryCharge: number;
  currency: string;
  status: "pending_payment" | "paid" | "failed" | "cancelled";
  fulfillmentStatus: string;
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
    razorpayOrderHistory?: HistoryItem[];
    razorpayCreateLockToken?: string;
    razorpayCreateLockExpiresAt?: Date | null;
  };
};

// ---- mocks (hoisted so static imports see them) ----------------------------
const {
  getCartSessionId,
  rzpOrdersCreate,
  rzpOrdersFetchPayments,
  rzpPaymentsFetch,
  orderModel,
  productModel,
  cartModel,
  notifyOrderPaid,
  testModel,
} = vi.hoisted(() => ({
  getCartSessionId: vi.fn(),
  rzpOrdersCreate: vi.fn(),
  rzpOrdersFetchPayments: vi.fn(),
  rzpPaymentsFetch: vi.fn(),
  orderModel: {
    findById: vi.fn(),
    findOne: vi.fn(),
    find: vi.fn(),
    findOneAndUpdate: vi.fn(),
    updateOne: vi.fn(),
  },
  productModel: {
    findById: vi.fn(),
    updateOne: vi.fn(),
  },
  cartModel: { findOneAndUpdate: vi.fn() },
  notifyOrderPaid: vi.fn(),
  testModel: {
    findOne: vi.fn(),
    findById: vi.fn(),
    updateOne: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({
  connectDB: vi.fn(async () => ({
    startSession: async () => ({
      withTransaction: async (fn: () => Promise<void>) => fn(),
      endSession: async () => undefined,
    }),
  })),
}));
vi.mock("@/lib/commerce", () => ({
  getCartSessionId: () => getCartSessionId(),
}));
vi.mock("razorpay", () => ({
  default: class {
    orders = { create: rzpOrdersCreate, fetchPayments: rzpOrdersFetchPayments };
    payments = { fetch: rzpPaymentsFetch };
  },
}));
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
vi.mock("@/lib/models/Product", () => ({ Product: productModel }));
vi.mock("@/lib/models/Cart", () => ({ Cart: cartModel }));
vi.mock("@/lib/email/order-notifications", () => ({ notifyOrderPaid }));
vi.mock("@/lib/models/RazorpayTestPayment", () => ({
  RazorpayTestPayment: testModel,
}));

// ---- stateful fake Order collection ----------------------------------------
function getPath(obj: Obj, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = obj;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null) return undefined;
    if (Array.isArray(cur)) {
      const rest = parts.slice(i).join(".");
      return cur.map((item) => getPath(item as Obj, rest));
    }
    cur = (cur as Obj)[parts[i]];
  }
  return cur;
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

function matchCondition(val: unknown, cond: unknown): boolean {
  if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
    const c = cond as Obj;
    if ("$exists" in c) {
      return c.$exists ? val !== undefined : val === undefined;
    }
    if ("$in" in c) {
      return Array.isArray(c.$in) && c.$in.includes(val);
    }
    if ("$ne" in c) {
      return Array.isArray(val) ? !val.includes(c.$ne) : val !== c.$ne;
    }
    if ("$lte" in c) {
      if (val == null) return false;
      const lhs = val instanceof Date ? val.getTime() : Number(val);
      const rhs = c.$lte instanceof Date ? c.$lte.getTime() : Number(c.$lte);
      return lhs <= rhs;
    }
  }
  if (Array.isArray(val)) return val.includes(cond);
  return val === cond;
}

function matchFilter(doc: FakeOrderDoc, filter: Obj): boolean {
  const raw = doc as unknown as Obj;
  return Object.entries(filter).every(([k, cond]) => {
    if (k === "$or" && Array.isArray(cond)) {
      return cond.some((sub) => matchFilter(doc, sub as Obj));
    }
    return matchCondition(getPath(raw, k), cond);
  });
}

function installFakeOrders(initialDocs: FakeOrderDoc[]) {
  const docs = initialDocs.map((d) => structuredClone(d));

  orderModel.findById.mockImplementation(async (id: string) => {
    const found = docs.find((d) => d._id === String(id));
    return found ? structuredClone(found) : null;
  });

  orderModel.findOne.mockImplementation(async (filter: Obj) => {
    const found = docs.find((d) => matchFilter(d, filter));
    return found ? structuredClone(found) : null;
  });

  orderModel.find.mockImplementation(
    async (filter: Obj, _proj?: unknown, opts?: { limit?: number }) => {
      const matched = docs
        .filter((d) => matchFilter(d, filter))
        .map((d) => structuredClone(d));
      return typeof opts?.limit === "number"
        ? matched.slice(0, opts.limit)
        : matched;
    },
  );

  orderModel.findOneAndUpdate.mockImplementation(async (filter: Obj, update: Obj) => {
    const found = docs.find((d) => matchFilter(d, filter));
    if (!found) return null;
    for (const [k, v] of Object.entries((update.$set ?? {}) as Obj)) {
      setPath(found as unknown as Obj, k, structuredClone(v));
    }
    return structuredClone(found);
  });

  orderModel.updateOne.mockImplementation(async (filter: Obj, update: Obj) => {
    const found = docs.find((d) => matchFilter(d, filter));
    if (!found) return { matchedCount: 0, modifiedCount: 0 };
    for (const [k, v] of Object.entries((update.$set ?? {}) as Obj)) {
      setPath(found as unknown as Obj, k, structuredClone(v));
    }
    return { matchedCount: 1, modifiedCount: 1 };
  });

  return docs;
}

const ORDER_ID_1 = "65f000000000000000000001";
const ORDER_ID_2 = "65f000000000000000000002";

function makeOrder(overrides: Partial<FakeOrderDoc> = {}): FakeOrderDoc {
  return {
    _id: ORDER_ID_1,
    orderNumber: "CS-TEST-001",
    sessionId: "sess_1",
    customer: { name: "Asha", email: "asha@example.com", phone: "9999999999" },
    items: [
      {
        productId: "65f000000000000000000099",
        name: "Notebook",
        image: "/book.webp",
        unitPrice: 100,
        quantity: 1,
      },
    ],
    subtotal: 100,
    deliveryCharge: 50,
    currency: "INR",
    status: "pending_payment",
    fulfillmentStatus: "awaiting_payment",
    payment: {
      provider: "razorpay",
      demoRef: "",
      razorpayOrderId: "",
      razorpayPaymentId: "",
      razorpayAmount: 0,
      razorpayOrderHistory: [],
      razorpayCreateLockToken: "",
      razorpayCreateLockExpiresAt: null,
    },
    ...overrides,
  };
}

function createOrderReq(orderId = ORDER_ID_1) {
  return new Request("http://localhost/api/payments/razorpay/create-order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId }),
  });
}

function statusReq(orderId = ORDER_ID_1) {
  return new Request("http://localhost/api/payments/razorpay/status", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId }),
  });
}

function webhookReq(payload: unknown, secret: string, eventId = "evt_1") {
  const raw = JSON.stringify(payload);
  return new Request("http://localhost/api/payments/razorpay/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": hmac(secret, raw),
      "x-razorpay-event-id": eventId,
    },
    body: raw,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED = "true";
  process.env.RAZORPAY_KEY_ID = "rzp_test_customer";
  process.env.RAZORPAY_KEY_SECRET = "cust_secret";
  process.env.RAZORPAY_WEBHOOK_SECRET = "cust_wh_secret";
  process.env.RAZORPAY_TEST_WEBHOOK_SECRET = "admin_test_wh_secret";
  delete process.env.RAZORPAY_ALLOW_LIVE;
  getCartSessionId.mockResolvedValue("sess_1");
  productModel.findById.mockResolvedValue({ _id: "65f000000000000000000099", stock: 10 });
  productModel.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
  cartModel.findOneAndUpdate.mockResolvedValue({});
  notifyOrderPaid.mockResolvedValue(undefined);
});

// ---- unit tests for pure matching & timestamp helpers ----------------------
describe("razorpay order-matching and historical timestamp helpers", () => {
  it("matches current ID, history IDs, and stays safe on legacy orders without history", () => {
    const legacy = { payment: { razorpayOrderId: "order_legacy" } };
    expect(orderHasRazorpayOrderId(legacy, "order_legacy")).toBe(true);
    expect(orderHasRazorpayOrderId(legacy, "order_other")).toBe(false);

    const withHistory = {
      payment: {
        razorpayOrderId: "order_new",
        razorpayOrderHistory: [
          { razorpayOrderId: "order_old", amount: 10000, currency: "INR", createdAt: new Date("2026-01-01T00:00:00Z") },
          { razorpayOrderId: "order_new", amount: 15000, currency: "INR", createdAt: new Date("2026-01-02T00:00:00Z") },
        ],
      },
    };
    expect(orderHasRazorpayOrderId(withHistory, "order_new")).toBe(true);
    expect(orderHasRazorpayOrderId(withHistory, "order_old")).toBe(true);
    expect(orderHasRazorpayOrderId(withHistory, "order_unknown")).toBe(false);
    expect(getAssociatedRazorpayOrderIds(withHistory)).toEqual(["order_new", "order_old"]);
  });

  it("preserves original createdAt for known history entries without overwriting", () => {
    const originalTime = new Date("2026-01-01T10:00:00Z");
    const nextTime = new Date("2026-01-02T12:00:00Z");
    const order = {
      currency: "INR",
      payment: {
        razorpayOrderId: "order_v1",
        razorpayAmount: 10000,
        razorpayOrderHistory: [
          { razorpayOrderId: "order_v1", amount: 10000, currency: "INR", createdAt: originalTime },
        ],
      },
    };

    const updated = buildUpdatedRazorpayHistory(order, {
      razorpayOrderId: "order_v2",
      amount: 15000,
      currency: "INR",
      createdAt: nextTime,
    });

    expect(updated).toHaveLength(2);
    expect(updated[0]).toEqual({
      razorpayOrderId: "order_v1",
      amount: 10000,
      currency: "INR",
      createdAt: originalTime,
    });
    expect(updated[1]).toEqual({
      razorpayOrderId: "order_v2",
      amount: 15000,
      currency: "INR",
      createdAt: nextTime,
    });
  });

  it("does not fabricate createdAt when backfilling a legacy order ID with unknown timestamp", () => {
    const nextTime = new Date("2026-01-02T12:00:00Z");
    const legacyOrder = {
      currency: "INR",
      payment: { razorpayOrderId: "order_legacy", razorpayAmount: 10000 },
    };

    const updated = buildUpdatedRazorpayHistory(legacyOrder, {
      razorpayOrderId: "order_v2",
      amount: 15000,
      currency: "INR",
      createdAt: nextTime,
    });

    expect(updated).toHaveLength(2);
    expect(updated[0]).toEqual({
      razorpayOrderId: "order_legacy",
      amount: 10000,
      currency: "INR",
    });
    expect(updated[0].createdAt).toBeUndefined();
    expect(updated[1].createdAt).toEqual(nextTime);

    // Calling again with same nextEntry must not add duplicates.
    const deduped = buildUpdatedRazorpayHistory(
      { currency: "INR", payment: { razorpayOrderId: "order_v2", razorpayOrderHistory: updated } },
      { razorpayOrderId: "order_v2", amount: 15000, currency: "INR", createdAt: nextTime },
    );
    expect(deduped.map((h) => h.razorpayOrderId)).toEqual(["order_legacy", "order_v2"]);
  });

  it("checks reusability against provider, amount and currency", () => {
    const base = {
      currency: "INR",
      payment: { provider: "razorpay", razorpayOrderId: "order_1", razorpayAmount: 15000 },
    };
    expect(isReusableRazorpayOrder(base, 15000, "INR")).toBe(true);
    expect(isReusableRazorpayOrder(base, 20000, "INR")).toBe(false);
    expect(isReusableRazorpayOrder(base, 15000, "USD")).toBe(false);
  });
});

// ---- create-order idempotency & lock concurrency tests ---------------------
describe("customer create-order idempotency and lock safety", () => {
  it("1. two simultaneous create-order requests create only one Razorpay order and both return it", async () => {
    const docs = installFakeOrders([makeOrder()]);
    let createCalls = 0;
    rzpOrdersCreate.mockImplementation(async () => {
      createCalls++;
      await new Promise((r) => setTimeout(r, 40));
      return { id: `order_RZP_${createCalls}` };
    });

    const { POST } = await import("@/app/api/payments/razorpay/create-order/route");
    const [resA, resB] = await Promise.all([POST(createOrderReq()), POST(createOrderReq())]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.json();
    const bodyB = await resB.json();

    expect(rzpOrdersCreate).toHaveBeenCalledTimes(1);
    expect(bodyA.razorpayOrderId).toBe("order_RZP_1");
    expect(bodyB.razorpayOrderId).toBe("order_RZP_1");
    expect(docs[0].payment.razorpayOrderId).toBe("order_RZP_1");
    expect(docs[0].payment.razorpayCreateLockToken).toBe("");
    expect(docs[0].payment.razorpayOrderHistory?.map((h) => h.razorpayOrderId)).toEqual([
      "order_RZP_1",
    ]);
  });

  it("2. reuses an existing Razorpay order when amount and currency match", async () => {
    const docs = installFakeOrders([
      makeOrder({
        status: "failed",
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_EXISTING",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            {
              razorpayOrderId: "order_EXISTING",
              amount: 15000,
              currency: "INR",
              createdAt: new Date("2026-01-01T00:00:00Z"),
            },
          ],
          razorpayCreateLockToken: "",
          razorpayCreateLockExpiresAt: null,
        },
      }),
    ]);

    const { POST } = await import("@/app/api/payments/razorpay/create-order/route");
    const res = await POST(createOrderReq());
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.razorpayOrderId).toBe("order_EXISTING");
    expect(rzpOrdersCreate).not.toHaveBeenCalled();
    expect(docs[0].status).toBe("pending_payment");
  });

  it("3. handles an amount change without losing the previous Razorpay order ID or fabricating its timestamp", async () => {
    const docs = installFakeOrders([
      makeOrder({
        subtotal: 200,
        deliveryCharge: 50,
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_OLD_150",
          razorpayAmount: 15000,
          razorpayOrderHistory: undefined,
          razorpayCreateLockToken: "",
          razorpayCreateLockExpiresAt: null,
        },
      }),
    ]);
    rzpOrdersCreate.mockResolvedValue({ id: "order_NEW_250" });

    const { POST } = await import("@/app/api/payments/razorpay/create-order/route");
    const res = await POST(createOrderReq());
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(rzpOrdersCreate).toHaveBeenCalledTimes(1);
    expect(body.razorpayOrderId).toBe("order_NEW_250");
    expect(docs[0].payment.razorpayOrderId).toBe("order_NEW_250");
    expect(docs[0].payment.razorpayOrderHistory?.map((h) => h.razorpayOrderId)).toEqual([
      "order_OLD_150",
      "order_NEW_250",
    ]);
    expect(docs[0].payment.razorpayOrderHistory?.[0].createdAt).toBeUndefined();
    expect(docs[0].payment.razorpayOrderHistory?.[1].createdAt).toBeInstanceOf(Date);
  });

  it("4. recovers immediately after a definite 4xx Razorpay rejection by releasing the lock", async () => {
    const docs = installFakeOrders([makeOrder()]);
    rzpOrdersCreate
      .mockRejectedValueOnce({ statusCode: 400, error: { description: "Invalid receipt" } })
      .mockResolvedValueOnce({ id: "order_RECOVERED" });

    const { POST } = await import("@/app/api/payments/razorpay/create-order/route");
    const first = await POST(createOrderReq());
    expect(first.status).toBe(500);
    expect(docs[0].payment.razorpayCreateLockToken).toBe("");
    expect(docs[0].payment.razorpayCreateLockExpiresAt).toBeNull();

    const second = await POST(createOrderReq());
    expect(second.status).toBe(200);
    expect((await second.json()).razorpayOrderId).toBe("order_RECOVERED");
    expect(rzpOrdersCreate).toHaveBeenCalledTimes(2);
  });

  it("5. slow Razorpay response renews lock so a concurrent caller cannot create a second external order", async () => {
    const docs = installFakeOrders([makeOrder()]);

    let resolveSlow!: (v: { id: string }) => void;
    rzpOrdersCreate.mockImplementation(
      () =>
        new Promise<{ id: string }>((r) => {
          resolveSlow = r;
        }),
    );

    const lockConfig = {
      lockTtlMs: 70,
      renewIntervalMs: 20,
      apiTimeoutMs: 400,
      pollDelayMs: 10,
      maxPolls: 3,
    };

    // Start Request A; its Razorpay call takes longer than lockTtlMs (70ms).
    const reqA = getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docs[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });

    // Wait past initial lockTtlMs (70ms) so renewal MUST have kept the lock alive.
    await new Promise((r) => setTimeout(r, 95));
    expect(docs[0].payment.razorpayCreateLockToken).toBeTruthy();

    // Request B arrives after initial TTL elapsed: lock was renewed, so B must NOT create a second order.
    const resB = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docs[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resB).toEqual({ kind: "in_progress" });
    expect(rzpOrdersCreate).toHaveBeenCalledTimes(1);

    // Request A finishes and commits the single Razorpay order.
    resolveSlow({ id: "order_SLOW_SINGLE" });
    const resA = await reqA;
    expect(resA.kind).toBe("ok");
    if (resA.kind === "ok") {
      expect(resA.razorpayOrderId).toBe("order_SLOW_SINGLE");
    }
    expect(rzpOrdersCreate).toHaveBeenCalledTimes(1);
    expect(docs[0].payment.razorpayOrderId).toBe("order_SLOW_SINGLE");
    expect(docs[0].payment.razorpayCreateLockToken).toBe("");
  });

  it("6. uncertain timeout does not release lock immediately, blocks immediate duplicate, and commits late success", async () => {
    const docs = installFakeOrders([makeOrder()]);

    let resolveDelayed!: (v: { id: string }) => void;
    rzpOrdersCreate.mockImplementation(
      () =>
        new Promise<{ id: string }>((r) => {
          resolveDelayed = r;
        }),
    );

    const lockConfig = {
      lockTtlMs: 250,
      renewIntervalMs: 80,
      apiTimeoutMs: 35,
      pollDelayMs: 10,
      maxPolls: 2,
    };

    // Request A times out locally at 35ms while Razorpay call is still in flight.
    const resA = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docs[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resA.kind).toBe("uncertain");
    // Lock MUST remain held during cooldown (not released on uncertain timeout).
    expect(docs[0].payment.razorpayCreateLockToken).toBeTruthy();

    // Immediate retry B arrives while lock cooldown is still active -> blocked, no second API call.
    const resB = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docs[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resB).toEqual({ kind: "in_progress" });
    expect(rzpOrdersCreate).toHaveBeenCalledTimes(1);

    // Delayed Razorpay response finally arrives before lock TTL expires -> persisted atomically.
    resolveDelayed({ id: "order_LATE_SUCCESS" });
    await new Promise((r) => setTimeout(r, 20));
    expect(docs[0].payment.razorpayOrderId).toBe("order_LATE_SUCCESS");
    expect(docs[0].payment.razorpayCreateLockToken).toBe("");

    // Subsequent retry C reuses the persisted order with zero additional Razorpay API calls.
    const resC = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docs[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resC.kind).toBe("ok");
    if (resC.kind === "ok") {
      expect(resC.razorpayOrderId).toBe("order_LATE_SUCCESS");
    }
    expect(rzpOrdersCreate).toHaveBeenCalledTimes(1);
  });

  it("7. uncertain network/5xx error keeps lock until TTL cooldown so an immediate retry cannot duplicate", async () => {
    const docs = installFakeOrders([makeOrder()]);
    rzpOrdersCreate.mockRejectedValueOnce(new Error("socket hang up"));

    const lockConfig = {
      lockTtlMs: 200,
      renewIntervalMs: 80,
      apiTimeoutMs: 500,
      pollDelayMs: 10,
      maxPolls: 2,
    };

    const resA = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docs[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resA.kind).toBe("uncertain");
    expect(docs[0].payment.razorpayCreateLockToken).toBeTruthy();

    const resB = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docs[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resB).toEqual({ kind: "in_progress" });
    expect(rzpOrdersCreate).toHaveBeenCalledTimes(1);
  });

  it("8. stale lock token cannot renew the lock or overwrite the order", async () => {
    const docs = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_CURRENT",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_CURRENT", amount: 15000, currency: "INR", createdAt: new Date() },
          ],
          razorpayCreateLockToken: "token_ACTIVE",
          razorpayCreateLockExpiresAt: new Date(Date.now() + 30_000),
        },
      }),
    ]);

    const renewed = await renewCreateLock(ORDER_ID_1, "token_STALE", 30_000);
    expect(renewed).toBe(false);

    const committed = await commitCreatedRazorpayOrder({
      order: structuredClone(docs[0]) as unknown as OrderDocument,
      lockToken: "token_STALE",
      razorpayOrderId: "order_OVERWRITE_ATTEMPT",
      amount: 15000,
      currency: "INR",
    });
    expect(committed).toBe(false);
    expect(docs[0].payment.razorpayOrderId).toBe("order_CURRENT");
    expect(docs[0].payment.razorpayCreateLockToken).toBe("token_ACTIVE");
  });

  it("9. recovers cleanly after a genuinely expired abandoned lock (process crash)", async () => {
    const docs = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "",
          razorpayAmount: 0,
          razorpayOrderHistory: [],
          razorpayCreateLockToken: "token_CRASHED_PROCESS",
          razorpayCreateLockExpiresAt: new Date(Date.now() - 5_000),
        },
      }),
    ]);
    rzpOrdersCreate.mockResolvedValue({ id: "order_AFTER_CRASH" });

    const { POST } = await import("@/app/api/payments/razorpay/create-order/route");
    const res = await POST(createOrderReq());
    expect(res.status).toBe(200);
    expect((await res.json()).razorpayOrderId).toBe("order_AFTER_CRASH");
    expect(rzpOrdersCreate).toHaveBeenCalledTimes(1);
    expect(docs[0].payment.razorpayOrderId).toBe("order_AFTER_CRASH");
    expect(docs[0].payment.razorpayCreateLockToken).toBe("");
  });

  it("9b. synchronous failure from getRazorpayClient() or orders.create() stops heartbeat and releases lock", async () => {
    // Case A: getRazorpayClient() throws synchronously (e.g. missing key).
    const docsA = installFakeOrders([makeOrder()]);
    delete process.env.RAZORPAY_KEY_ID;

    const lockConfig = {
      lockTtlMs: 80,
      renewIntervalMs: 15,
      apiTimeoutMs: 200,
      pollDelayMs: 10,
      maxPolls: 2,
    };

    const resA = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docsA[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resA.kind).toBe("failed");
    expect(docsA[0].payment.razorpayCreateLockToken).toBe("");
    expect(docsA[0].payment.razorpayCreateLockExpiresAt).toBeNull();
    const updateCallsAfterA = orderModel.updateOne.mock.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    expect(orderModel.updateOne.mock.calls.length).toBe(updateCallsAfterA);

    // Case B: rzp.orders.create() throws synchronously after heartbeat is started.
    process.env.RAZORPAY_KEY_ID = "rzp_test_customer";
    const docsB = installFakeOrders([makeOrder()]);
    rzpOrdersCreate.mockImplementationOnce(() => {
      throw new Error("synchronous SDK validation failure");
    });

    const resB = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docsB[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resB).toEqual({
      kind: "failed",
      reason: "synchronous SDK validation failure",
    });
    expect(docsB[0].payment.razorpayCreateLockToken).toBe("");
    expect(docsB[0].payment.razorpayCreateLockExpiresAt).toBeNull();
    const updateCallsAfterB = orderModel.updateOne.mock.calls.length;
    // Wait longer than 3x renewIntervalMs to prove the heartbeat was cleared.
    await new Promise((r) => setTimeout(r, 60));
    expect(orderModel.updateOne.mock.calls.length).toBe(updateCallsAfterB);
  });

  it("9c. reclaims a non-empty lock token when expiry is missing or null, and keeps future expiry locked", async () => {
    const lockConfig = {
      lockTtlMs: 80,
      renewIntervalMs: 30,
      apiTimeoutMs: 200,
      pollDelayMs: 10,
      maxPolls: 2,
    };

    // Case 1: non-empty token with missing (undefined) expiry -> claimable.
    const docsMissing = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "",
          razorpayAmount: 0,
          razorpayOrderHistory: [],
          razorpayCreateLockToken: "token_NO_EXPIRY",
          razorpayCreateLockExpiresAt: undefined,
        },
      }),
    ]);
    rzpOrdersCreate.mockResolvedValueOnce({ id: "order_FROM_MISSING_EXP" });
    const resMissing = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docsMissing[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resMissing.kind).toBe("ok");
    if (resMissing.kind === "ok") {
      expect(resMissing.razorpayOrderId).toBe("order_FROM_MISSING_EXP");
    }
    expect(docsMissing[0].payment.razorpayOrderId).toBe("order_FROM_MISSING_EXP");
    expect(docsMissing[0].payment.razorpayCreateLockToken).toBe("");

    // Case 2: non-empty token with null expiry -> claimable.
    const docsNull = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "",
          razorpayAmount: 0,
          razorpayOrderHistory: [],
          razorpayCreateLockToken: "token_NULL_EXPIRY",
          razorpayCreateLockExpiresAt: null,
        },
      }),
    ]);
    rzpOrdersCreate.mockResolvedValueOnce({ id: "order_FROM_NULL_EXP" });
    const resNull = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docsNull[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resNull.kind).toBe("ok");
    if (resNull.kind === "ok") {
      expect(resNull.razorpayOrderId).toBe("order_FROM_NULL_EXP");
    }
    expect(docsNull[0].payment.razorpayOrderId).toBe("order_FROM_NULL_EXP");
    expect(docsNull[0].payment.razorpayCreateLockToken).toBe("");

    // Case 3: non-empty token with future expiry -> remains locked (in_progress).
    const docsFuture = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "",
          razorpayAmount: 0,
          razorpayOrderHistory: [],
          razorpayCreateLockToken: "token_ACTIVE_FUTURE",
          razorpayCreateLockExpiresAt: new Date(Date.now() + 30_000),
        },
      }),
    ]);
    const resFuture = await getOrCreateCustomerRazorpayOrder({
      order: structuredClone(docsFuture[0]) as unknown as OrderDocument,
      amount: 15000,
      currency: "INR",
      lockConfig,
    });
    expect(resFuture).toEqual({ kind: "in_progress" });
    expect(docsFuture[0].payment.razorpayCreateLockToken).toBe("token_ACTIVE_FUTURE");
    // Only the 2 claimable cases above invoked Razorpay; future-locked case did not.
    expect(rzpOrdersCreate).toHaveBeenCalledTimes(2);
  });
});

// ---- manual payment status route tests -------------------------------------
describe("customer payment status route with historical Razorpay order IDs", () => {
  it("10. checks current and historical Razorpay order IDs and marks paid on verified match", async () => {
    const docs = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_NEW",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_OLD", amount: 15000, currency: "INR", createdAt: new Date("2026-01-01T00:00:00Z") },
            { razorpayOrderId: "order_NEW", amount: 15000, currency: "INR", createdAt: new Date("2026-01-02T00:00:00Z") },
          ],
        },
      }),
    ]);

    rzpOrdersFetchPayments.mockImplementation(async (rzpOrderId: string) => {
      if (rzpOrderId === "order_NEW") return { items: [] };
      if (rzpOrderId === "order_OLD") {
        return {
          items: [
            {
              id: "pay_HIST_OK",
              order_id: "order_OLD",
              amount: 15000,
              currency: "INR",
              status: "captured",
            },
          ],
        };
      }
      return { items: [] };
    });

    const { POST } = await import("@/app/api/payments/razorpay/status/route");
    const res = await POST(statusReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      order: { status: "paid", fulfillmentStatus: "confirmed" },
    });
    expect(rzpOrdersFetchPayments).toHaveBeenNthCalledWith(1, "order_NEW");
    expect(rzpOrdersFetchPayments).toHaveBeenNthCalledWith(2, "order_OLD");
    expect(docs[0].status).toBe("paid");
    expect(docs[0].payment.razorpayPaymentId).toBe("pay_HIST_OK");
  });

  it("11. does not mark paid if a historical Razorpay order payment has a mismatched amount", async () => {
    const docs = installFakeOrders([
      makeOrder({
        subtotal: 200,
        deliveryCharge: 50, // ₹250 = 25000 paise
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_NEW_250",
          razorpayAmount: 25000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_OLD_150", amount: 15000, currency: "INR" },
            { razorpayOrderId: "order_NEW_250", amount: 25000, currency: "INR", createdAt: new Date() },
          ],
        },
      }),
    ]);

    rzpOrdersFetchPayments.mockImplementation(async (rzpOrderId: string) => {
      if (rzpOrderId === "order_OLD_150") {
        return {
          items: [
            {
              id: "pay_OLD_SHORT",
              order_id: "order_OLD_150",
              amount: 15000, // does NOT match current 25000 payableAmount
              currency: "INR",
              status: "captured",
            },
          ],
        };
      }
      return { items: [] };
    });

    const { POST } = await import("@/app/api/payments/razorpay/status/route");
    const res = await POST(statusReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      order: { status: "pending_payment", fulfillmentStatus: "awaiting_payment" },
    });
    expect(docs[0].status).toBe("pending_payment");
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });
});

// ---- webhook matching & isolation tests ------------------------------------
describe("customer webhook matching and idempotency", () => {
  it("12. matches webhook by current Razorpay order ID and marks order paid", async () => {
    const docs = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_CURR",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_CURR", amount: 15000, currency: "INR", createdAt: new Date() },
          ],
        },
      }),
    ]);

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(
      webhookReq(
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_CURR_1",
                order_id: "order_CURR",
                amount: 15000,
                currency: "INR",
                status: "captured",
              },
            },
          },
        },
        "cust_wh_secret",
      ),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, markedPaid: true, alreadyPaid: false });
    expect(docs[0].status).toBe("paid");
    expect(docs[0].payment.razorpayPaymentId).toBe("pay_CURR_1");
    expect(productModel.updateOne).toHaveBeenCalledTimes(1);
    expect(notifyOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("13. falls back to validated payment.notes.orderId when current razorpayOrderId was replaced", async () => {
    const docs = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_NEW",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_OLD", amount: 15000, currency: "INR", createdAt: new Date() },
            { razorpayOrderId: "order_NEW", amount: 15000, currency: "INR", createdAt: new Date() },
          ],
        },
      }),
    ]);

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(
      webhookReq(
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_OLD_1",
                order_id: "order_OLD",
                amount: 15000,
                currency: "INR",
                status: "captured",
                notes: { orderId: ORDER_ID_1 },
              },
            },
          },
        },
        "cust_wh_secret",
      ),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, markedPaid: true, alreadyPaid: false });
    expect(orderModel.findById).toHaveBeenCalledWith(ORDER_ID_1);
    expect(docs[0].status).toBe("paid");
    expect(docs[0].payment.razorpayPaymentId).toBe("pay_OLD_1");
  });

  it("14. rejects an invalid or unrelated payment.notes.orderId fallback and never fulfils", async () => {
    const docs = installFakeOrders([
      makeOrder({
        _id: ORDER_ID_2,
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_BELONGS_TO_ORDER_2",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            {
              razorpayOrderId: "order_BELONGS_TO_ORDER_2",
              amount: 15000,
              currency: "INR",
              createdAt: new Date(),
            },
          ],
        },
      }),
    ]);

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(
      webhookReq(
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_UNRELATED",
                order_id: "order_NOT_ON_ORDER_2",
                amount: 15000,
                currency: "INR",
                status: "captured",
                notes: { orderId: ORDER_ID_2 },
              },
            },
          },
        },
        "cust_wh_secret",
      ),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(docs[0].status).toBe("pending_payment");
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("15. handles duplicate webhook delivery idempotently without duplicate stock deduction or emails", async () => {
    const docs = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_DUP",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_DUP", amount: 15000, currency: "INR", createdAt: new Date() },
          ],
        },
      }),
    ]);

    const payload = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_DUP_1",
            order_id: "order_DUP",
            amount: 15000,
            currency: "INR",
            status: "captured",
          },
        },
      },
    };

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const first = await POST(webhookReq(payload, "cust_wh_secret", "evt_dup_1"));
    const second = await POST(webhookReq(payload, "cust_wh_secret", "evt_dup_1"));

    expect(await first.json()).toEqual({ ok: true, markedPaid: true, alreadyPaid: false });
    expect(await second.json()).toEqual({ ok: true, markedPaid: false, alreadyPaid: true });
    expect(docs[0].status).toBe("paid");
    expect(productModel.updateOne).toHaveBeenCalledTimes(1);
    expect(notifyOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("16. admin Test Mode webhook stays isolated and never touches customer Orders even when customer payments are enabled", async () => {
    const docs = installFakeOrders([
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_ADMIN_TEST",
          razorpayAmount: 1000,
          razorpayOrderHistory: [],
        },
      }),
    ]);
    const testRecord = {
      _id: "t1",
      razorpayOrderId: "order_ADMIN_TEST",
      amount: 1000,
      currency: "INR",
      status: "created",
      processedEventIds: [] as string[],
      webhook: { verified: false, lastEvent: "", count: 0 },
    };
    testModel.findOne.mockResolvedValue(testRecord);
    testModel.findById.mockResolvedValue({ ...testRecord, status: "paid" });
    testModel.updateOne.mockResolvedValue({ modifiedCount: 1 });

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(
      webhookReq(
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_T1",
                order_id: "order_ADMIN_TEST",
                amount: 1000,
                currency: "INR",
                status: "captured",
                notes: { orderId: ORDER_ID_1 },
              },
            },
          },
        },
        "admin_test_wh_secret",
        "evt_admin_1",
      ),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, test: true, ignored: false });
    expect(testModel.updateOne).toHaveBeenCalledTimes(1);
    expect(orderModel.findOne).not.toHaveBeenCalled();
    expect(orderModel.find).not.toHaveBeenCalled();
    expect(orderModel.findById).not.toHaveBeenCalled();
    expect(docs[0].status).toBe("pending_payment");
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("17. two different Orders with the same current Razorpay order ID are rejected as ambiguous", async () => {
    const docs = installFakeOrders([
      makeOrder({
        _id: ORDER_ID_1,
        orderNumber: "CS-AMB-1",
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_SHARED_CURR",
          razorpayAmount: 15000,
          razorpayOrderHistory: [],
        },
      }),
      makeOrder({
        _id: ORDER_ID_2,
        orderNumber: "CS-AMB-2",
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_SHARED_CURR",
          razorpayAmount: 15000,
          razorpayOrderHistory: [],
        },
      }),
    ]);

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(
      webhookReq(
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_AMB_CURR",
                order_id: "order_SHARED_CURR",
                amount: 15000,
                currency: "INR",
                status: "captured",
              },
            },
          },
        },
        "cust_wh_secret",
      ),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rejected: true, ambiguous: true });
    expect(docs[0].status).toBe("pending_payment");
    expect(docs[1].status).toBe("pending_payment");
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("18. two different Orders with the same historical Razorpay order ID are rejected as ambiguous", async () => {
    const docs = installFakeOrders([
      makeOrder({
        _id: ORDER_ID_1,
        orderNumber: "CS-AMB-H1",
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_NEW_1",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_SHARED_HIST", amount: 15000, currency: "INR" },
          ],
        },
      }),
      makeOrder({
        _id: ORDER_ID_2,
        orderNumber: "CS-AMB-H2",
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_NEW_2",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_SHARED_HIST", amount: 15000, currency: "INR" },
          ],
        },
      }),
    ]);

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(
      webhookReq(
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_AMB_HIST",
                order_id: "order_SHARED_HIST",
                amount: 15000,
                currency: "INR",
                status: "captured",
                notes: { orderId: ORDER_ID_1 },
              },
            },
          },
        },
        "cust_wh_secret",
      ),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rejected: true, ambiguous: true });
    expect(docs[0].status).toBe("pending_payment");
    expect(docs[1].status).toBe("pending_payment");
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("19. a current-ID match on one Order and a historical-ID match on another are rejected as ambiguous", async () => {
    const docs = installFakeOrders([
      makeOrder({
        _id: ORDER_ID_1,
        orderNumber: "CS-AMB-MIX1",
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_CROSS_MATCH",
          razorpayAmount: 15000,
          razorpayOrderHistory: [],
        },
      }),
      makeOrder({
        _id: ORDER_ID_2,
        orderNumber: "CS-AMB-MIX2",
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_OTHER_CURR",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_CROSS_MATCH", amount: 15000, currency: "INR" },
          ],
        },
      }),
    ]);

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(
      webhookReq(
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_AMB_MIX",
                order_id: "order_CROSS_MATCH",
                amount: 15000,
                currency: "INR",
                status: "captured",
              },
            },
          },
        },
        "cust_wh_secret",
      ),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rejected: true, ambiguous: true });
    expect(docs[0].status).toBe("pending_payment");
    expect(docs[1].status).toBe("pending_payment");
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("20. one Order matching through both its current ID and history is deduplicated to one unique match", async () => {
    const docs = installFakeOrders([
      makeOrder({
        _id: ORDER_ID_1,
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_SAME_BOTH",
          razorpayAmount: 15000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_SAME_BOTH", amount: 15000, currency: "INR", createdAt: new Date() },
          ],
        },
      }),
    ]);

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(
      webhookReq(
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_SAME_BOTH",
                order_id: "order_SAME_BOTH",
                amount: 15000,
                currency: "INR",
                status: "captured",
                notes: { orderId: ORDER_ID_1 },
              },
            },
          },
        },
        "cust_wh_secret",
      ),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, markedPaid: true, alreadyPaid: false });
    expect(docs[0].status).toBe("paid");
    expect(productModel.updateOne).toHaveBeenCalledTimes(1);
    expect(notifyOrderPaid).toHaveBeenCalledTimes(1);
  });
});
