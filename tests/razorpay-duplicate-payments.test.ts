import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hmac = (secret: string, msg: string) =>
  createHmac("sha256", secret).update(msg).digest("hex");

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
  fulfillmentStatus: string;
  payment: {
    provider: string;
    demoRef: string;
    gatewayPaymentId?: string;
    atomTxnId?: string;
    bankTxnId?: string;
    paidAt?: Date;
    verifiedAt?: Date;
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    razorpayAmount?: number;
    stockDeducted?: boolean;
    refundRequired?: boolean;
  };
};

type FakeDuplicateRecord = {
  orderId: string;
  razorpayOrderId: string;
  originalProvider: string;
  originalPaymentId: string;
  duplicatePaymentId: string;
  amount: number;
  currency: string;
  detectedAt: Date;
  status: string;
  notes: string;
};

const {
  getCartSessionId,
  rzpPaymentsFetch,
  orderModel,
  productModel,
  cartModel,
  duplicateModel,
  notifyOrderPaid,
} = vi.hoisted(() => ({
  getCartSessionId: vi.fn(),
  rzpPaymentsFetch: vi.fn(),
  orderModel: {
    findById: vi.fn(),
    findOne: vi.fn(),
    find: vi.fn(),
    findOneAndUpdate: vi.fn(),
    updateOne: vi.fn(),
  },
  productModel: { updateOne: vi.fn() },
  cartModel: { findOneAndUpdate: vi.fn() },
  duplicateModel: { updateOne: vi.fn(), findOne: vi.fn() },
  notifyOrderPaid: vi.fn(),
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
    orders = { create: vi.fn(), fetchPayments: vi.fn() };
    payments = { fetch: rzpPaymentsFetch };
  },
}));
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
vi.mock("@/lib/models/Product", () => ({ Product: productModel }));
vi.mock("@/lib/models/Cart", () => ({ Cart: cartModel }));
vi.mock("@/lib/models/RazorpayDuplicatePayment", () => ({
  RazorpayDuplicatePayment: duplicateModel,
}));
vi.mock("@/lib/email/order-notifications", () => ({ notifyOrderPaid }));
vi.mock("@/lib/models/RazorpayTestPayment", () => ({
  RazorpayTestPayment: { findOne: vi.fn(), findById: vi.fn(), updateOne: vi.fn() },
}));

const ORDER_ID = "65f000000000000000000201";

function installStores(
  orderDoc: FakeOrder,
  opts: { simulateConcurrentE11000?: boolean } = {},
) {
  const order = structuredClone(orderDoc);
  const duplicates = new Map<string, FakeDuplicateRecord>();
  let concurrentInsertRace = Boolean(opts.simulateConcurrentE11000);

  orderModel.findById.mockImplementation(async (id: string) =>
    String(id) === order._id ? structuredClone(order) : null,
  );
  orderModel.findOne.mockImplementation(async (filter: Obj) => {
    if (filter["payment.razorpayOrderId"] === order.payment.razorpayOrderId) {
      return structuredClone(order);
    }
    return null;
  });
  orderModel.find.mockImplementation(async (filter: Obj) => {
    if (filter["payment.razorpayOrderId"] === order.payment.razorpayOrderId) {
      return [structuredClone(order)];
    }
    return [];
  });

  duplicateModel.findOne.mockImplementation(async (filter: Obj) => {
    const dupId = String(filter.duplicatePaymentId || "");
    const existing = duplicates.get(dupId);
    return existing ? structuredClone(existing) : null;
  });

  duplicateModel.updateOne.mockImplementation(
    async (filter: Obj, update: Obj) => {
      const dupId = String(filter.duplicatePaymentId || "");
      // Simulate two concurrent upserts racing on the unique duplicatePaymentId index.
      if (concurrentInsertRace) {
        await Promise.resolve();
        if (duplicates.has(dupId)) {
          concurrentInsertRace = false;
          const dupErr = new Error("E11000 duplicate key error") as Error & {
            code?: number;
          };
          dupErr.code = 11000;
          throw dupErr;
        }
      }
      if (duplicates.has(dupId)) {
        return { matchedCount: 1, modifiedCount: 0, upsertedCount: 0 };
      }
      const doc = structuredClone(
        (update.$setOnInsert ?? {}) as FakeDuplicateRecord,
      );
      duplicates.set(dupId, doc);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    },
  );

  return { order, duplicates };
}

function makePaidOrder(overrides: Partial<FakeOrder> = {}): FakeOrder {
  return {
    _id: ORDER_ID,
    orderNumber: "CS-DUP-001",
    sessionId: "sess_dup",
    customer: { name: "Ravi", email: "ravi@example.com", phone: "9999999999" },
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
    status: "paid",
    fulfillmentStatus: "confirmed",
    payment: {
      provider: "razorpay",
      demoRef: "",
      razorpayOrderId: "order_DUP_TEST",
      razorpayPaymentId: "pay_FIRST_ORIG",
      gatewayPaymentId: "pay_FIRST_ORIG",
      razorpayAmount: 15000,
      stockDeducted: true,
      refundRequired: false,
    },
    ...overrides,
  };
}

function webhookReq(paymentId: string, razorpayOrderId = "order_DUP_TEST") {
  const raw = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: razorpayOrderId,
          amount: 15000,
          currency: "INR",
          status: "captured",
        },
      },
    },
  });
  return new Request("http://localhost/api/payments/razorpay/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": hmac("cust_wh_secret", raw),
      "x-razorpay-event-id": `evt_${paymentId}`,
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
  delete process.env.RAZORPAY_TEST_WEBHOOK_SECRET;
  delete process.env.RAZORPAY_ALLOW_LIVE;
  getCartSessionId.mockResolvedValue("sess_dup");
});

describe("durable recording of second distinct captured Razorpay payments", () => {
  it("1 & 2. preserves original payment and persists one durable duplicate record before returning 200", async () => {
    const { order, duplicates } = installStores(makePaidOrder());
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_SECOND_NEW"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      duplicatePaymentRecorded: true,
      alreadyRecorded: false,
    });
    // Response must not leak sensitive payment IDs.
    expect(JSON.stringify(body)).not.toContain("pay_SECOND_NEW");
    expect(JSON.stringify(body)).not.toContain("pay_FIRST_ORIG");

    // Original order payment remains completely untouched.
    expect(order.payment.razorpayPaymentId).toBe("pay_FIRST_ORIG");
    expect(order.payment.gatewayPaymentId).toBe("pay_FIRST_ORIG");
    expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(orderModel.updateOne).not.toHaveBeenCalled();
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();

    // Durable record stored with pending_review status.
    expect(duplicates.size).toBe(1);
    const rec = duplicates.get("pay_SECOND_NEW");
    expect(rec).toMatchObject({
      orderId: ORDER_ID,
      razorpayOrderId: "order_DUP_TEST",
      originalProvider: "razorpay",
      originalPaymentId: "pay_FIRST_ORIG",
      duplicatePaymentId: "pay_SECOND_NEW",
      amount: 15000,
      currency: "INR",
      status: "pending_review",
    });
    expect(rec?.detectedAt).toBeInstanceOf(Date);
  });

  it("3. repeated webhook delivery for the same duplicate payment creates no duplicate record", async () => {
    const { duplicates } = installStores(makePaidOrder());
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const first = await POST(webhookReq("pay_SECOND_RETRY"));
    const second = await POST(webhookReq("pay_SECOND_RETRY"));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toEqual({
      ok: true,
      duplicatePaymentRecorded: true,
      alreadyRecorded: false,
    });
    expect(await second.json()).toEqual({
      ok: true,
      duplicatePaymentRecorded: true,
      alreadyRecorded: true,
    });
    expect(duplicates.size).toBe(1);
  });

  it("4. persistence failure returns retryable HTTP 500 so Razorpay retries the webhook", async () => {
    installStores(makePaidOrder());
    duplicateModel.updateOne.mockRejectedValueOnce(new Error("MongoWriteError: disk full"));
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_PERSIST_FAIL"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Processing failed" });
  });

  it("5. cross-provider already-paid order (e.g. NTT DATA) detects Razorpay capture and preserves original provider details", async () => {
    const atomPaidOrder = makePaidOrder({
      payment: {
        provider: "nttdata",
        demoRef: "",
        atomTxnId: "ATOM_TXN_999",
        gatewayPaymentId: "ATOM_TXN_999",
        razorpayOrderId: "order_CROSS_PROV",
        razorpayPaymentId: "",
        razorpayAmount: 15000,
      },
    });
    const { order, duplicates } = installStores(atomPaidOrder);
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_RZP_ON_ATOM_ORDER", "order_CROSS_PROV"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      duplicatePaymentRecorded: true,
      alreadyRecorded: false,
    });

    // Original NTT DATA payment details preserved.
    expect(order.payment.provider).toBe("nttdata");
    expect(order.payment.atomTxnId).toBe("ATOM_TXN_999");
    expect(order.payment.razorpayPaymentId).toBe("");

    const rec = duplicates.get("pay_RZP_ON_ATOM_ORDER");
    expect(rec).toMatchObject({
      orderId: ORDER_ID,
      razorpayOrderId: "order_CROSS_PROV",
      originalProvider: "nttdata",
      originalPaymentId: "ATOM_TXN_999",
      duplicatePaymentId: "pay_RZP_ON_ATOM_ORDER",
      status: "pending_review",
    });
  });

  it("6. same payment ID remains idempotent and creates zero duplicate records", async () => {
    const { duplicates } = installStores(makePaidOrder());
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_FIRST_ORIG"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      markedPaid: false,
      alreadyPaid: true,
    });
    expect(duplicates.size).toBe(0);
    expect(duplicateModel.updateOne).not.toHaveBeenCalled();
  });

  it("7. concurrent duplicate webhook deliveries remain safe (handles E11000 unique-index race)", async () => {
    const { duplicates } = installStores(makePaidOrder(), {
      simulateConcurrentE11000: true,
    });
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const [resA, resB] = await Promise.all([
      POST(webhookReq("pay_CONCURRENT_DUP")),
      POST(webhookReq("pay_CONCURRENT_DUP")),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = await resA.json();
    const bodyB = await resB.json();
    expect(bodyA.duplicatePaymentRecorded).toBe(true);
    expect(bodyB.duplicatePaymentRecorded).toBe(true);
    expect([bodyA.alreadyRecorded, bodyB.alreadyRecorded].sort()).toEqual([false, true]);
    expect(duplicates.size).toBe(1);
  });

  it("8. verification route returns clear 409 duplicate-payment result without overwriting original payment ID", async () => {
    const { order, duplicates } = installStores(makePaidOrder());
    const sig = hmac("cust_secret", "order_DUP_TEST|pay_SECOND_VERIFY");
    rzpPaymentsFetch.mockResolvedValue({
      id: "pay_SECOND_VERIFY",
      order_id: "order_DUP_TEST",
      amount: 15000,
      currency: "INR",
      status: "captured",
    });

    const { POST } = await import("@/app/api/payments/razorpay/verify/route");
    const res = await POST(
      new Request("http://localhost/api/payments/razorpay/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: ORDER_ID,
          razorpay_order_id: "order_DUP_TEST",
          razorpay_payment_id: "pay_SECOND_VERIFY",
          razorpay_signature: sig,
        }),
      }),
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ verified: false, duplicatePayment: true });
    expect(JSON.stringify(body)).not.toContain("pay_FIRST_ORIG");
    expect(JSON.stringify(body)).not.toContain("pay_SECOND_VERIFY");
    expect(order.payment.razorpayPaymentId).toBe("pay_FIRST_ORIG");
    expect(duplicates.size).toBe(1);
    expect(duplicates.get("pay_SECOND_VERIFY")?.status).toBe("pending_review");
  });

  it("9. existing record with a different orderId is rejected with HTTP 500", async () => {
    const { duplicates } = installStores(makePaidOrder());
    duplicates.set("pay_CONFLICT_ORDER", {
      orderId: "65f000000000000000000999", // different orderId
      razorpayOrderId: "order_DUP_TEST",
      originalProvider: "razorpay",
      originalPaymentId: "pay_FIRST_ORIG",
      duplicatePaymentId: "pay_CONFLICT_ORDER",
      amount: 15000,
      currency: "INR",
      detectedAt: new Date(),
      status: "pending_review",
      notes: "",
    });
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_CONFLICT_ORDER"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Processing failed" });
    expect(duplicateModel.findOne).toHaveBeenCalledWith({
      duplicatePaymentId: "pay_CONFLICT_ORDER",
    });
  });

  it("10. existing record with a different razorpayOrderId is rejected with HTTP 500", async () => {
    const { duplicates } = installStores(makePaidOrder());
    duplicates.set("pay_CONFLICT_RZP_ORDER", {
      orderId: ORDER_ID,
      razorpayOrderId: "order_DIFFERENT_RZP", // different Razorpay order ID
      originalProvider: "razorpay",
      originalPaymentId: "pay_FIRST_ORIG",
      duplicatePaymentId: "pay_CONFLICT_RZP_ORDER",
      amount: 15000,
      currency: "INR",
      detectedAt: new Date(),
      status: "pending_review",
      notes: "",
    });
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_CONFLICT_RZP_ORDER"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Processing failed" });
  });

  it("11. E11000 with matching existing record is accepted as alreadyRecorded", async () => {
    const { duplicates } = installStores(makePaidOrder());
    duplicates.set("pay_E11000_MATCH", {
      orderId: ORDER_ID,
      razorpayOrderId: "order_DUP_TEST",
      originalProvider: "razorpay",
      originalPaymentId: "pay_FIRST_ORIG",
      duplicatePaymentId: "pay_E11000_MATCH",
      amount: 15000,
      currency: "INR",
      detectedAt: new Date(),
      status: "pending_review",
      notes: "",
    });
    duplicateModel.updateOne.mockRejectedValueOnce(
      Object.assign(new Error("E11000 duplicate key error"), { code: 11000 }),
    );
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_E11000_MATCH"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      duplicatePaymentRecorded: true,
      alreadyRecorded: true,
    });
    expect(duplicateModel.findOne).toHaveBeenCalledWith({
      duplicatePaymentId: "pay_E11000_MATCH",
    });
  });

  it("12. E11000 with conflicting existing record is rejected with HTTP 500", async () => {
    const { duplicates } = installStores(makePaidOrder());
    duplicates.set("pay_E11000_CONFLICT", {
      orderId: ORDER_ID,
      razorpayOrderId: "order_DUP_TEST",
      originalProvider: "razorpay",
      originalPaymentId: "pay_FIRST_ORIG",
      duplicatePaymentId: "pay_E11000_CONFLICT",
      amount: 99999, // conflicting amount
      currency: "INR",
      detectedAt: new Date(),
      status: "pending_review",
      notes: "",
    });
    duplicateModel.updateOne.mockRejectedValueOnce(
      Object.assign(new Error("E11000 duplicate key error"), { code: 11000 }),
    );
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_E11000_CONFLICT"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Processing failed" });
  });

  it("13. unexpected zero-match/zero-upsert result throws and returns HTTP 500", async () => {
    installStores(makePaidOrder());
    duplicateModel.updateOne.mockResolvedValueOnce({
      matchedCount: 0,
      modifiedCount: 0,
      upsertedCount: 0,
    });
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const res = await POST(webhookReq("pay_ZERO_RESULT"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Processing failed" });
  });
});
