import { beforeEach, describe, expect, it, vi } from "vitest";

type Obj = Record<string, unknown>;

const {
  requireAdmin,
  orderModel,
  duplicateModel,
  notifyOrderShipped,
  notifyOrderDelivered,
} = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  orderModel: {
    findById: vi.fn(),
  },
  duplicateModel: {
    find: vi.fn(),
    findById: vi.fn(),
    countDocuments: vi.fn(),
    findOneAndUpdate: vi.fn(),
  },
  notifyOrderShipped: vi.fn(),
  notifyOrderDelivered: vi.fn(),
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdmin: () => requireAdmin(),
}));
vi.mock("@/lib/db", () => ({
  connectDB: vi.fn(async () => undefined),
}));
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
vi.mock("@/lib/models/RazorpayDuplicatePayment", () => ({
  RazorpayDuplicatePayment: duplicateModel,
}));
vi.mock("@/lib/email/order-notifications", () => ({
  notifyOrderShipped: (order: unknown) => notifyOrderShipped(order),
  notifyOrderDelivered: (order: unknown) => notifyOrderDelivered(order),
}));

const VALID_ORDER_ID = "65f000000000000000000401";
const VALID_DUP_ID = "65f000000000000000000501";

function makeOrder(overrides: Obj = {}) {
  const save = vi.fn(async () => undefined);
  return {
    _id: VALID_ORDER_ID,
    orderNumber: "CS-ADM-001",
    status: "paid",
    fulfillmentStatus: "confirmed",
    subtotal: 110,
    deliveryCharge: 50,
    currency: "INR",
    customer: { name: "Nila", email: "nila@example.com", phone: "9876543210" },
    items: [{ productId: "65f000000000000000000099", name: "Book", unitPrice: 55, quantity: 2 }],
    payment: {
      provider: "razorpay",
      razorpayPaymentId: "pay_1",
      refundRequired: false,
    },
    delivery: {
      agencyName: "",
      agencyEmail: "",
      trackingNumber: "",
      notes: "",
    },
    emailLog: [],
    save,
    ...overrides,
  };
}

function makeDupRecord(overrides: Obj = {}) {
  return {
    _id: VALID_DUP_ID,
    orderId: VALID_ORDER_ID,
    razorpayOrderId: "order_DUP_1",
    originalProvider: "razorpay",
    originalPaymentId: "pay_ORIG_1",
    duplicatePaymentId: "pay_DUP_1",
    amount: 16000,
    currency: "INR",
    detectedAt: new Date("2026-12-05T10:00:00Z"),
    status: "pending_review",
    notes: "",
    createdAt: new Date("2026-12-05T10:00:00Z"),
    updatedAt: new Date("2026-12-05T10:00:00Z"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  requireAdmin.mockResolvedValue({ username: "Cultscribe" });
  notifyOrderShipped.mockImplementation(async (order: { fulfillmentStatus: string }) => {
    order.fulfillmentStatus = "shipped";
  });
  notifyOrderDelivered.mockImplementation(async (order: { fulfillmentStatus: string }) => {
    order.fulfillmentStatus = "delivered";
  });
});

describe("PATCH /api/admin/orders/[id] — refund_pending and unpaid protection", () => {
  const callPatch = async (id: string, body: Obj) => {
    const { PATCH } = await import("@/app/api/admin/orders/[id]/route");
    return PATCH(
      new Request(`http://localhost/api/admin/orders/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id }) },
    );
  };

  it("rejects shipping an unpaid order with HTTP 409", async () => {
    const order = makeOrder({
      status: "pending_payment",
      fulfillmentStatus: "awaiting_payment",
    });
    orderModel.findById.mockResolvedValue(order);

    const res = await callPatch(VALID_ORDER_ID, { fulfillmentStatus: "shipped" });
    expect(res.status).toBe(409);
    expect(notifyOrderShipped).not.toHaveBeenCalled();
    expect(order.save).not.toHaveBeenCalled();
  });

  it("rejects packing, shipping, or delivering a refund_pending order with HTTP 409", async () => {
    for (const nextStatus of ["packed", "shipped", "delivered", "confirmed"]) {
      const order = makeOrder({
        status: "paid",
        fulfillmentStatus: "refund_pending",
        payment: { provider: "razorpay", razorpayPaymentId: "pay_1", refundRequired: true },
      });
      orderModel.findById.mockResolvedValue(order);

      const res = await callPatch(VALID_ORDER_ID, { fulfillmentStatus: nextStatus });
      expect(res.status, nextStatus).toBe(409);
      expect(order.fulfillmentStatus).toBe("refund_pending");
      expect(notifyOrderShipped).not.toHaveBeenCalled();
      expect(notifyOrderDelivered).not.toHaveBeenCalled();
      expect(order.save).not.toHaveBeenCalled();
    }
  });

  it("allows saving delivery notes on a refund_pending order without altering payment or fulfillment status", async () => {
    const order = makeOrder({
      status: "paid",
      fulfillmentStatus: "refund_pending",
      payment: { provider: "razorpay", razorpayPaymentId: "pay_1", refundRequired: true },
    });
    orderModel.findById.mockResolvedValue(order);

    const res = await callPatch(VALID_ORDER_ID, { notes: "Refund initiated in Razorpay Dashboard" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.order.status).toBe("paid");
    expect(body.order.fulfillmentStatus).toBe("refund_pending");
    expect(order.delivery.notes).toBe("Refund initiated in Razorpay Dashboard");
    expect(order.save).toHaveBeenCalledTimes(1);
    expect(notifyOrderShipped).not.toHaveBeenCalled();
  });

  it("allows shipping and delivering an eligible paid confirmed order and preserves email notifications", async () => {
    const order = makeOrder({ status: "paid", fulfillmentStatus: "confirmed" });
    orderModel.findById.mockResolvedValue(order);

    const shipRes = await callPatch(VALID_ORDER_ID, {
      trackingNumber: "TRK123",
      fulfillmentStatus: "shipped",
    });
    expect(shipRes.status).toBe(200);
    expect(notifyOrderShipped).toHaveBeenCalledTimes(1);

    const delivRes = await callPatch(VALID_ORDER_ID, {
      fulfillmentStatus: "delivered",
    });
    expect(delivRes.status).toBe(200);
    expect(notifyOrderDelivered).toHaveBeenCalledTimes(1);
  });
});

describe("Admin duplicate-payment endpoints", () => {
  function mockFindChain(rows: unknown[]) {
    const chain = {
      sort: vi.fn(),
      skip: vi.fn(),
      limit: vi.fn(),
      lean: vi.fn(async () => rows),
    };
    chain.sort.mockReturnValue(chain);
    chain.skip.mockReturnValue(chain);
    chain.limit.mockReturnValue(chain);
    duplicateModel.find.mockReturnValue(chain);
    return chain;
  }

  it("requires admin authentication on both GET and PATCH endpoints", async () => {
    requireAdmin.mockResolvedValue(null);
    const listRoute = await import("@/app/api/admin/duplicate-payments/route");
    const patchRoute = await import("@/app/api/admin/duplicate-payments/[id]/route");

    const getRes = await listRoute.GET(
      new Request("http://localhost/api/admin/duplicate-payments"),
    );
    expect(getRes.status).toBe(401);

    const patchRes = await patchRoute.PATCH(
      new Request(`http://localhost/api/admin/duplicate-payments/${VALID_DUP_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      }),
      { params: Promise.resolve({ id: VALID_DUP_ID }) },
    );
    expect(patchRes.status).toBe(401);
    expect(duplicateModel.find).not.toHaveBeenCalled();
    expect(duplicateModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("supports status filtering, newest-first sorting, and pagination", async () => {
    const rec = makeDupRecord();
    const chain = mockFindChain([rec]);
    duplicateModel.countDocuments
      .mockResolvedValueOnce(15) // filtered total
      .mockResolvedValueOnce(4); // pendingCount

    const { GET } = await import("@/app/api/admin/duplicate-payments/route");
    const res = await GET(
      new Request(
        "http://localhost/api/admin/duplicate-payments?status=pending_review&page=2&limit=5",
      ),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(duplicateModel.find).toHaveBeenCalledWith({ status: "pending_review" });
    expect(chain.sort).toHaveBeenCalledWith({ detectedAt: -1, createdAt: -1 });
    expect(chain.skip).toHaveBeenCalledWith(5);
    expect(chain.limit).toHaveBeenCalledWith(5);
    expect(body.pagination).toEqual({ page: 2, limit: 5, total: 15, totalPages: 3 });
    expect(body.pendingCount).toBe(4);
    expect(body.records).toHaveLength(1);
    expect(body.records[0]).toMatchObject({
      id: VALID_DUP_ID,
      orderId: VALID_ORDER_ID,
      originalPaymentId: "pay_ORIG_1",
      duplicatePaymentId: "pay_DUP_1",
      amount: 16000,
      currency: "INR",
      status: "pending_review",
    });
  });

  it("rejects invalid status filters, invalid pagination, and invalid IDs", async () => {
    const { GET } = await import("@/app/api/admin/duplicate-payments/route");
    const { PATCH } = await import("@/app/api/admin/duplicate-payments/[id]/route");

    expect(
      (await GET(new Request("http://localhost/api/admin/duplicate-payments?status=bogus"))).status,
    ).toBe(400);
    expect(
      (await GET(new Request("http://localhost/api/admin/duplicate-payments?limit=500"))).status,
    ).toBe(400);
    expect(
      (await GET(new Request("http://localhost/api/admin/duplicate-payments?page=0"))).status,
    ).toBe(400);

    const badId = await PATCH(
      new Request("http://localhost/api/admin/duplicate-payments/not-an-object-id", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      }),
      { params: Promise.resolve({ id: "not-an-object-id" }) },
    );
    expect(badId.status).toBe(400);
  });

  it("refuses to mark a duplicate payment as refunded manually without verified refund confirmation", async () => {
    const { PATCH } = await import("@/app/api/admin/duplicate-payments/[id]/route");
    const res = await PATCH(
      new Request(`http://localhost/api/admin/duplicate-payments/${VALID_DUP_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "refunded", notes: "Tried clicking refunded" }),
      }),
      { params: Promise.resolve({ id: VALID_DUP_ID }) },
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/Razorpay Dashboard/i);
    expect(duplicateModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("updates review status and notes while preserving immutable audit fields", async () => {
    const updatedDoc = makeDupRecord({
      status: "resolved",
      notes: "Refunded via Razorpay Dashboard rfnd_123",
    });
    duplicateModel.findOneAndUpdate.mockReturnValue({
      lean: vi.fn(async () => updatedDoc),
    });

    const { PATCH } = await import("@/app/api/admin/duplicate-payments/[id]/route");
    const res = await PATCH(
      new Request(`http://localhost/api/admin/duplicate-payments/${VALID_DUP_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        // Attempt to tamper with immutable audit fields alongside status/notes.
        body: JSON.stringify({
          status: "resolved",
          notes: "Refunded via Razorpay Dashboard rfnd_123",
          duplicatePaymentId: "pay_TAMPERED",
          amount: 1,
        }),
      }),
      { params: Promise.resolve({ id: VALID_DUP_ID }) },
    );

    expect(res.status).toBe(200);
    // $set MUST contain ONLY status and notes (immutable audit fields untouched),
    // and status updates guard atomically against overwriting "refunded".
    expect(duplicateModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: VALID_DUP_ID, status: { $ne: "refunded" } },
      {
        $set: {
          status: "resolved",
          notes: "Refunded via Razorpay Dashboard rfnd_123",
        },
      },
      { new: true },
    );
    const body = await res.json();
    expect(body.record).toMatchObject({
      originalPaymentId: "pay_ORIG_1",
      duplicatePaymentId: "pay_DUP_1",
      amount: 16000,
      status: "resolved",
      notes: "Refunded via Razorpay Dashboard rfnd_123",
    });
  });

  it("rejects transitioning a refunded record to resolved or pending_review with HTTP 409", async () => {
    const { PATCH } = await import("@/app/api/admin/duplicate-payments/[id]/route");

    for (const targetStatus of ["resolved", "pending_review"] as const) {
      duplicateModel.findOneAndUpdate.mockReturnValueOnce({
        lean: vi.fn(async () => null),
      });
      duplicateModel.findById.mockReturnValueOnce({
        lean: vi.fn(async () => makeDupRecord({ status: "refunded" })),
      });

      const res = await PATCH(
        new Request(`http://localhost/api/admin/duplicate-payments/${VALID_DUP_ID}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: targetStatus, notes: "Attempt status change" }),
        }),
        { params: Promise.resolve({ id: VALID_DUP_ID }) },
      );

      expect(res.status, targetStatus).toBe(409);
      const body = await res.json();
      expect(body.error).toMatch(/terminal/i);
    }
  });

  it("allows notes-only updates on a refunded record without changing status", async () => {
    const updatedDoc = makeDupRecord({
      status: "refunded",
      notes: "Audit ref: Razorpay refund rfnd_987 confirmed",
    });
    duplicateModel.findOneAndUpdate.mockReturnValueOnce({
      lean: vi.fn(async () => updatedDoc),
    });

    const { PATCH } = await import("@/app/api/admin/duplicate-payments/[id]/route");
    const res = await PATCH(
      new Request(`http://localhost/api/admin/duplicate-payments/${VALID_DUP_ID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notes: "Audit ref: Razorpay refund rfnd_987 confirmed" }),
      }),
      { params: Promise.resolve({ id: VALID_DUP_ID }) },
    );

    expect(res.status).toBe(200);
    expect(duplicateModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: VALID_DUP_ID },
      { $set: { notes: "Audit ref: Razorpay refund rfnd_987 confirmed" } },
      { new: true },
    );
    const body = await res.json();
    expect(body.record).toMatchObject({
      status: "refunded",
      notes: "Audit ref: Razorpay refund rfnd_987 confirmed",
    });
  });
});
