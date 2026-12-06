import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_LIVE_TEST_AMOUNT_PAISE,
  ADMIN_LIVE_TEST_CURRENCY,
  assertLiveTestPaymentMatches,
  getAdminLiveTestConfig,
  LiveTestPaymentMismatchError,
} from "@/lib/payments/razorpay/live-test-mode";

const hmac = (secret: string, msg: string) =>
  createHmac("sha256", secret).update(msg).digest("hex");

type Obj = Record<string, unknown>;

type FakeLiveRecord = {
  _id: string;
  label: "LIVE_TEST";
  razorpayOrderId: string;
  razorpayPaymentId: string;
  amount: number;
  currency: string;
  status: "created" | "authorized" | "paid" | "failed";
  createdBy: string;
  browserVerifiedAt?: Date;
  webhook: {
    verified: boolean;
    lastEvent: string;
    receivedAt?: Date;
    count: number;
  };
  processedEventIds: string[];
  lastError: string;
  createdAt: Date;
};

const {
  requireAdmin,
  rzpOrdersCreate,
  rzpPaymentsFetch,
  liveTestModel,
  testModel,
  orderModel,
  productModel,
  cartModel,
  notifyOrderPaid,
} = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  rzpOrdersCreate: vi.fn(),
  rzpPaymentsFetch: vi.fn(),
  liveTestModel: {
    create: vi.fn(),
    findOne: vi.fn(),
    findById: vi.fn(),
    updateOne: vi.fn(),
  },
  testModel: {
    findOne: vi.fn(),
    findById: vi.fn(),
    updateOne: vi.fn(),
  },
  orderModel: {
    find: vi.fn(),
    findById: vi.fn(),
    findOne: vi.fn(),
    findOneAndUpdate: vi.fn(),
    updateOne: vi.fn(),
  },
  productModel: {
    updateOne: vi.fn(),
  },
  cartModel: {
    findOneAndUpdate: vi.fn(),
  },
  notifyOrderPaid: vi.fn(),
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdmin: () => requireAdmin(),
}));
vi.mock("@/lib/db", () => ({
  connectDB: vi.fn(async () => ({
    startSession: async () => ({
      withTransaction: async (fn: () => Promise<void>) => fn(),
      endSession: async () => undefined,
    }),
  })),
}));
vi.mock("razorpay", () => ({
  default: class {
    orders = { create: rzpOrdersCreate };
    payments = { fetch: rzpPaymentsFetch };
  },
}));
vi.mock("@/lib/models/RazorpayLiveTestPayment", () => ({
  RazorpayLiveTestPayment: liveTestModel,
}));
vi.mock("@/lib/models/RazorpayTestPayment", () => ({
  RazorpayTestPayment: testModel,
}));
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
vi.mock("@/lib/models/Product", () => ({ Product: productModel }));
vi.mock("@/lib/models/Cart", () => ({ Cart: cartModel }));
vi.mock("@/lib/models/RazorpayDuplicatePayment", () => ({
  RazorpayDuplicatePayment: { updateOne: vi.fn(), findOne: vi.fn() },
}));
vi.mock("@/lib/email/order-notifications", () => ({
  notifyOrderPaid: (order: unknown) => notifyOrderPaid(order),
}));

function setNested(obj: Obj, path: string, value: unknown) {
  const parts = path.split(".");
  let cur: Obj = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k] as Obj;
  }
  cur[parts[parts.length - 1]] = value;
}

function bindLiveTestStore(initial: FakeLiveRecord[]) {
  const store = initial.map((r) => structuredClone(r));

  liveTestModel.create.mockImplementation(async (doc: Obj) => {
    const rec: FakeLiveRecord = {
      _id: `live_${store.length + 1}`,
      label: "LIVE_TEST",
      razorpayOrderId: String(doc.razorpayOrderId),
      razorpayPaymentId: "",
      amount: Number(doc.amount),
      currency: String(doc.currency || "INR"),
      status: "created",
      createdBy: String(doc.createdBy || ""),
      webhook: { verified: false, lastEvent: "", count: 0 },
      processedEventIds: [],
      lastError: "",
      createdAt: new Date(),
    };
    store.push(rec);
    return structuredClone(rec);
  });

  liveTestModel.findOne.mockImplementation((query?: Obj) => {
    const found =
      !query || Object.keys(query).length === 0
        ? store[store.length - 1] ?? null
        : store.find((r) => r.razorpayOrderId === query.razorpayOrderId) ?? null;
    const result = found ? structuredClone(found) : null;
    return Object.assign(Promise.resolve(result), {
      sort: () => Promise.resolve(result),
    });
  });

  liveTestModel.findById.mockImplementation(async (id: string) => {
    const found = store.find((r) => r._id === id) ?? null;
    return found ? structuredClone(found) : null;
  });

  liveTestModel.updateOne.mockImplementation(async (filter: Obj, update: Obj) => {
    const rec = store.find((r) => r._id === filter._id);
    if (!rec) return { matchedCount: 0, modifiedCount: 0 };
    if (
      filter.status &&
      typeof filter.status === "object" &&
      "$ne" in (filter.status as Obj) &&
      rec.status === (filter.status as { $ne: unknown }).$ne
    ) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    if (
      filter.processedEventIds &&
      typeof filter.processedEventIds === "object" &&
      "$ne" in (filter.processedEventIds as Obj) &&
      rec.processedEventIds.includes(
        String((filter.processedEventIds as { $ne: string }).$ne),
      )
    ) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    if (update.$set && typeof update.$set === "object") {
      for (const [k, v] of Object.entries(update.$set as Obj)) {
        setNested(rec as unknown as Obj, k, v);
      }
    }
    if (update.$inc && typeof update.$inc === "object") {
      for (const [k, v] of Object.entries(update.$inc as Obj)) {
        if (k === "webhook.count") {
          rec.webhook.count += Number(v);
        }
      }
    }
    if (update.$addToSet && typeof update.$addToSet === "object") {
      const evt = (update.$addToSet as { processedEventIds?: string })
        .processedEventIds;
      if (evt && !rec.processedEventIds.includes(evt)) {
        rec.processedEventIds.push(evt);
      }
    }
    return { matchedCount: 1, modifiedCount: 1 };
  });

  return store;
}

function makeLiveRecord(overrides: Partial<FakeLiveRecord> = {}): FakeLiveRecord {
  return {
    _id: "live_1",
    label: "LIVE_TEST",
    razorpayOrderId: "order_live_test_1",
    razorpayPaymentId: "",
    amount: ADMIN_LIVE_TEST_AMOUNT_PAISE,
    currency: ADMIN_LIVE_TEST_CURRENCY,
    status: "created",
    createdBy: "Cultscribe",
    webhook: { verified: false, lastEvent: "", count: 0 },
    processedEventIds: [],
    lastError: "",
    createdAt: new Date("2026-12-06T10:00:00Z"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  requireAdmin.mockResolvedValue({ username: "Cultscribe" });
  process.env.RAZORPAY_ALLOW_LIVE = "true";
  process.env.RAZORPAY_KEY_ID = "rzp_live_admin123";
  process.env.RAZORPAY_KEY_SECRET = "live_secret_xyz";
  process.env.RAZORPAY_WEBHOOK_SECRET = "live_webhook_sec";
  process.env.RAZORPAY_TEST_WEBHOOK_SECRET = "test_webhook_sec";
  delete process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED;
});

describe("Admin ₹1 Razorpay LIVE payment test", () => {
  it("rejects non-admin requests with HTTP 401 on all LIVE test endpoints", async () => {
    requireAdmin.mockResolvedValue(null);

    const statusRoute = await import("@/app/api/admin/razorpay-live-test/route");
    const createRoute = await import("@/app/api/admin/razorpay-live-test/create/route");
    const verifyRoute = await import("@/app/api/admin/razorpay-live-test/verify/route");

    expect((await statusRoute.GET()).status).toBe(401);
    expect((await createRoute.POST()).status).toBe(401);
    expect(
      (
        await verifyRoute.POST(
          new Request("http://localhost/api/admin/razorpay-live-test/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              razorpay_order_id: "order_live_test_1",
              razorpay_payment_id: "pay_1",
              razorpay_signature: "sig",
            }),
          }),
        )
      ).status,
    ).toBe(401);

    expect(rzpOrdersCreate).not.toHaveBeenCalled();
    expect(rzpPaymentsFetch).not.toHaveBeenCalled();
  });

  it("requires RAZORPAY_ALLOW_LIVE=true and valid rzp_live_* credentials", () => {
    expect(
      getAdminLiveTestConfig({
        RAZORPAY_ALLOW_LIVE: "false",
        RAZORPAY_KEY_ID: "rzp_live_abc",
        RAZORPAY_KEY_SECRET: "sec",
      }),
    ).toEqual({ ok: false, reason: "live_disabled" });

    expect(
      getAdminLiveTestConfig({
        RAZORPAY_ALLOW_LIVE: "true",
        RAZORPAY_KEY_ID: "rzp_test_abc",
        RAZORPAY_KEY_SECRET: "sec",
      }),
    ).toEqual({ ok: false, reason: "test_key_rejected" });

    expect(
      getAdminLiveTestConfig({
        RAZORPAY_ALLOW_LIVE: "true",
        RAZORPAY_KEY_ID: "rzp_live_",
        RAZORPAY_KEY_SECRET: "sec",
      }),
    ).toEqual({ ok: false, reason: "invalid_key_format" });

    expect(
      getAdminLiveTestConfig({
        RAZORPAY_ALLOW_LIVE: "true",
        RAZORPAY_KEY_ID: "rzp_live_abc",
        RAZORPAY_KEY_SECRET: "rzp_live_abc",
      }),
    ).toEqual({ ok: false, reason: "invalid_credentials" });

    expect(
      getAdminLiveTestConfig({
        RAZORPAY_ALLOW_LIVE: "true",
        RAZORPAY_KEY_ID: "rzp_live_abc",
        RAZORPAY_KEY_SECRET: "live_sec",
      }),
    ).toMatchObject({ ok: true, keyId: "rzp_live_abc" });
  });

  it("always creates a ₹1.00 (100 paise) INR order with admin_live_test notes and ignores client-supplied amounts", async () => {
    bindLiveTestStore([]);
    rzpOrdersCreate.mockResolvedValue({ id: "order_live_created_1" });

    const { POST } = await import("@/app/api/admin/razorpay-live-test/create/route");
    const res = await POST();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body).toEqual({
      keyId: "rzp_live_admin123",
      razorpayOrderId: "order_live_created_1",
      amount: 100,
      currency: "INR",
    });
    // Secret must never be returned to the browser.
    expect(JSON.stringify(body)).not.toContain("live_secret_xyz");
    expect(JSON.stringify(body)).not.toContain("live_webhook_sec");

    expect(rzpOrdersCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 100,
        currency: "INR",
        notes: expect.objectContaining({
          purpose: "admin_live_test",
          label: "LIVE_TEST",
          admin: "Cultscribe",
        }),
      }),
    );
    expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(cartModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("rejects invalid signatures, mismatched amount/currency/order, and uncaptured payments without marking PAID", async () => {
    const store = bindLiveTestStore([makeLiveRecord()]);
    const { POST } = await import("@/app/api/admin/razorpay-live-test/verify/route");

    const callVerify = (paymentId: string, signature: string) =>
      POST(
        new Request("http://localhost/api/admin/razorpay-live-test/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            razorpay_order_id: "order_live_test_1",
            razorpay_payment_id: paymentId,
            razorpay_signature: signature,
          }),
        }),
      );

    // 1. Invalid signature
    const badSig = await callVerify("pay_bad_sig", "0".repeat(64));
    expect(badSig.status).toBe(400);
    expect(rzpPaymentsFetch).not.toHaveBeenCalled();
    expect(store[0].status).toBe("created");

    // 2. Amount mismatch (both above and below 100 paise)
    for (const badAmount of [50, 99, 101, 500]) {
      const pid = `pay_amt_${badAmount}`;
      const sigAmt = hmac("live_secret_xyz", `order_live_test_1|${pid}`);
      rzpPaymentsFetch.mockResolvedValueOnce({
        id: pid,
        order_id: "order_live_test_1",
        amount: badAmount,
        currency: "INR",
        status: "captured",
      });
      expect((await callVerify(pid, sigAmt)).status, `amount=${badAmount}`).toBe(400);
      expect(store[0].status, `amount=${badAmount}`).toBe("created");
    }

    // 2b. Fetched payment ID mismatch must be rejected without updating the record
    const sigPidMismatch = hmac("live_secret_xyz", "order_live_test_1|pay_requested");
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_different_returned",
      order_id: "order_live_test_1",
      amount: 100,
      currency: "INR",
      status: "captured",
    });
    const pidMismatchRes = await callVerify("pay_requested", sigPidMismatch);
    expect(pidMismatchRes.status).toBe(400);
    expect(store[0].status).toBe("created");
    expect(store[0].razorpayPaymentId).toBe("");

    // 3. Currency mismatch
    const sig2 = hmac("live_secret_xyz", "order_live_test_1|pay_wrong_cur");
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_wrong_cur",
      order_id: "order_live_test_1",
      amount: 100,
      currency: "USD",
      status: "captured",
    });
    expect((await callVerify("pay_wrong_cur", sig2)).status).toBe(400);
    expect(store[0].status).toBe("created");

    // 4. Order mismatch
    const sig3 = hmac("live_secret_xyz", "order_live_test_1|pay_wrong_ord");
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_wrong_ord",
      order_id: "order_other",
      amount: 100,
      currency: "INR",
      status: "captured",
    });
    expect((await callVerify("pay_wrong_ord", sig3)).status).toBe(400);
    expect(store[0].status).toBe("created");

    // 5. Authorized (not captured) must NOT become PAID
    const sig4 = hmac("live_secret_xyz", "order_live_test_1|pay_auth");
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_auth",
      order_id: "order_live_test_1",
      amount: 100,
      currency: "INR",
      status: "authorized",
    });
    const authRes = await callVerify("pay_auth", sig4);
    expect(authRes.status).toBe(200);
    const authBody = await authRes.json();
    expect(authBody.verified).toBe(false);
    expect(authBody.payment.status).toBe("authorized");
    expect(store[0].status).toBe("authorized");

    // 6. Captured payment becomes PAID without touching customer orders/stock/emails
    const sig5 = hmac("live_secret_xyz", "order_live_test_1|pay_cap");
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_cap",
      order_id: "order_live_test_1",
      amount: 100,
      currency: "INR",
      status: "captured",
    });
    const capRes = await callVerify("pay_cap", sig5);
    expect(capRes.status).toBe(200);
    const capBody = await capRes.json();
    expect(capBody.verified).toBe(true);
    expect(capBody.payment.status).toBe("paid");
    expect(capBody.payment.browserVerifiedAt).toBeTruthy();
    expect(store[0].status).toBe("paid");

    expect(orderModel.find).not.toHaveBeenCalled();
    expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(cartModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("routes LIVE webhook events for a LIVE_TEST order to RazorpayLiveTestPayment idempotently without touching customer Orders or stock", async () => {
    const store = bindLiveTestStore([makeLiveRecord()]);
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const payload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_live_wh_1",
            order_id: "order_live_test_1",
            amount: 100,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });

    const sendWh = (secret: string, eventId: string) =>
      POST(
        new Request("http://localhost/api/payments/razorpay/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-razorpay-signature": hmac(secret, payload),
            "x-razorpay-event-id": eventId,
          },
          body: payload,
        }),
      );

    // First LIVE webhook delivery updates the isolated LIVE_TEST record.
    const r1 = await sendWh("live_webhook_sec", "evt_live_1");
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({
      ok: true,
      liveTest: true,
      ignored: false,
      duplicate: false,
    });
    expect(store[0].status).toBe("paid");
    expect(store[0].webhook.verified).toBe(true);
    expect(store[0].webhook.lastEvent).toBe("payment.captured");
    expect(store[0].webhook.count).toBe(1);

    // Duplicate webhook event ID is idempotent.
    const r2 = await sendWh("live_webhook_sec", "evt_live_1");
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({
      ok: true,
      liveTest: true,
      ignored: false,
      duplicate: true,
    });
    expect(store[0].webhook.count).toBe(1);

    // Customer Orders, Product stock, Cart, emails, and TEST collection were never touched.
    expect(orderModel.find).not.toHaveBeenCalled();
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(cartModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
    expect(testModel.findOne).not.toHaveBeenCalled();

    // A TEST-secret-signed webhook NEVER touches RazorpayLiveTestPayment.
    testModel.findOne.mockResolvedValue(null);
    const rTest = await sendWh("test_webhook_sec", "evt_test_only");
    expect(rTest.status).toBe(200);
    expect(await rTest.json()).toMatchObject({ ok: true, test: true, ignored: true });
    expect(store[0].webhook.count).toBe(1);
  });

  it("enforces exact 100-paise amount in assertLiveTestPaymentMatches and Mongoose schema validation", async () => {
    // Even if a stored record were tampered to 500 and payment were 500, must reject != 100.
    expect(() =>
      assertLiveTestPaymentMatches(
        { razorpayOrderId: "order_1", amount: 500, currency: "INR" },
        { order_id: "order_1", amount: 500, currency: "INR" },
      ),
    ).toThrow(LiveTestPaymentMismatchError);

    expect(() =>
      assertLiveTestPaymentMatches(
        { razorpayOrderId: "order_1", amount: 50, currency: "INR" },
        { order_id: "order_1", amount: 50, currency: "INR" },
      ),
    ).toThrow(LiveTestPaymentMismatchError);

    expect(() =>
      assertLiveTestPaymentMatches(
        { razorpayOrderId: "order_1", amount: 100, currency: "INR" },
        { order_id: "order_1", amount: 100, currency: "INR" },
      ),
    ).not.toThrow();

    // Verify real Mongoose model rejects amounts != 100 paise.
    const actualMod = await vi.importActual<
      typeof import("@/lib/models/RazorpayLiveTestPayment")
    >("@/lib/models/RazorpayLiveTestPayment");
    const RealModel = actualMod.RazorpayLiveTestPayment;

    const tooLow = new RealModel({
      razorpayOrderId: "order_schema_low",
      amount: 99,
      currency: "INR",
    });
    expect(tooLow.validateSync()?.errors.amount).toBeTruthy();

    const tooHigh = new RealModel({
      razorpayOrderId: "order_schema_high",
      amount: 101,
      currency: "INR",
    });
    expect(tooHigh.validateSync()?.errors.amount).toBeTruthy();

    const exact = new RealModel({
      razorpayOrderId: "order_schema_ok",
      amount: 100,
      currency: "INR",
    });
    expect(exact.validateSync()).toBeUndefined();
  });

  it("hardens webhook events: ignores order.paid without payment, blocks non-captured payment.captured, and never marks payment.failed as PAID", async () => {
    const store = bindLiveTestStore([makeLiveRecord()]);
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    const sendRaw = (bodyObj: Obj, eventId: string) => {
      const raw = JSON.stringify(bodyObj);
      return POST(
        new Request("http://localhost/api/payments/razorpay/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-razorpay-signature": hmac("live_webhook_sec", raw),
            "x-razorpay-event-id": eventId,
          },
          body: raw,
        }),
      );
    };

    // 1. order.paid without a payment entity must be ignored safely without marking PAID.
    const orderOnlyRes = await sendRaw(
      {
        event: "order.paid",
        payload: {
          order: { entity: { id: "order_live_test_1", amount: 100, currency: "INR" } },
        },
      },
      "evt_order_only",
    );
    expect(orderOnlyRes.status).toBe(200);
    expect(await orderOnlyRes.json()).toEqual({ ok: true, ignored: true });
    expect(store[0].status).toBe("created");
    expect(store[0].razorpayPaymentId).toBe("");

    // 2. payment.captured with non-captured status (authorized) must NOT mark PAID.
    const nonCapRes = await sendRaw(
      {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_auth_only",
              order_id: "order_live_test_1",
              amount: 100,
              currency: "INR",
              status: "authorized",
            },
          },
        },
      },
      "evt_non_cap",
    );
    expect(nonCapRes.status).toBe(200);
    expect(store[0].status).toBe("created");

    // 3. Inconsistent payment.failed + captured must NOT change status to failed or paid,
    //    while preserving safe webhook bookkeeping and event-ID deduplication.
    const inconsistentFailRes = await sendRaw(
      {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_fail_weird",
              order_id: "order_live_test_1",
              amount: 100,
              currency: "INR",
              status: "captured",
              error_description: "Unexpected status",
            },
          },
        },
      },
      "evt_fail_inconsistent",
    );
    expect(inconsistentFailRes.status).toBe(200);
    expect(store[0].status).toBe("created");
    expect(store[0].webhook.verified).toBe(true);
    expect(store[0].webhook.lastEvent).toBe("payment.failed");
    expect(store[0].processedEventIds).toContain("evt_fail_inconsistent");

    // 3b. Genuine payment.failed + failed transitions the record to failed.
    const genuineFailRes = await sendRaw(
      {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_fail_real",
              order_id: "order_live_test_1",
              amount: 100,
              currency: "INR",
              status: "failed",
              error_description: "Bank declined",
            },
          },
        },
      },
      "evt_fail_real",
    );
    expect(genuineFailRes.status).toBe(200);
    expect(store[0].status).toBe("failed");
    expect(store[0].lastError).toBe("Bank declined");

    // 4. Genuine captured payment transitions to terminal PAID, and later payment.failed cannot downgrade it.
    const capRes = await sendRaw(
      {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_real_cap",
              order_id: "order_live_test_1",
              amount: 100,
              currency: "INR",
              status: "captured",
            },
          },
        },
      },
      "evt_real_cap",
    );
    expect(capRes.status).toBe(200);
    expect(store[0].status).toBe("paid");

    const lateFailRes = await sendRaw(
      {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_late_fail",
              order_id: "order_live_test_1",
              amount: 100,
              currency: "INR",
              status: "failed",
            },
          },
        },
      },
      "evt_late_fail",
    );
    expect(lateFailRes.status).toBe(200);
    expect(store[0].status).toBe("paid");
    expect(orderModel.find).not.toHaveBeenCalled();
    expect(productModel.updateOne).not.toHaveBeenCalled();
  });
});
