import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getRazorpayConfig,
  getWebhookSecrets,
  hmacMatches,
  verifyCheckoutSignature,
  verifyWebhookSignature,
} from "@/lib/payments/razorpay/config";

const hmac = (secret: string, msg: string) =>
  createHmac("sha256", secret).update(msg).digest("hex");

const { testModel, orderModel } = vi.hoisted(() => ({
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
}));

vi.mock("@/lib/db", () => ({
  connectDB: vi.fn(async () => ({
    startSession: async () => ({
      withTransaction: async (fn: () => Promise<void>) => fn(),
      endSession: async () => undefined,
    }),
  })),
}));
vi.mock("@/lib/models/RazorpayTestPayment", () => ({
  RazorpayTestPayment: testModel,
}));
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
vi.mock("@/lib/models/Product", () => ({
  Product: { updateOne: vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 })) },
}));
vi.mock("@/lib/models/Cart", () => ({
  Cart: { findOneAndUpdate: vi.fn(async () => ({})) },
}));
vi.mock("@/lib/email/order-notifications", () => ({
  notifyOrderPaid: vi.fn(async () => undefined),
}));
vi.mock("@/lib/models/RazorpayDuplicatePayment", () => ({
  RazorpayDuplicatePayment: { updateOne: vi.fn(), findOne: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  delete process.env.RAZORPAY_ALLOW_LIVE;
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  delete process.env.RAZORPAY_TEST_WEBHOOK_SECRET;
  delete process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED;
});

describe("getRazorpayConfig strict credential mode enforcement", () => {
  it("accepts rzp_test_* when RAZORPAY_ALLOW_LIVE is unset or false", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_123456";
    process.env.RAZORPAY_KEY_SECRET = "secret_value_abc";
    expect(getRazorpayConfig()).toEqual({
      keyId: "rzp_test_123456",
      keySecret: "secret_value_abc",
      mode: "test",
    });

    process.env.RAZORPAY_ALLOW_LIVE = "false";
    expect(getRazorpayConfig()).toMatchObject({ mode: "test" });
  });

  it("rejects rzp_live_* when RAZORPAY_ALLOW_LIVE is unset or false", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_live_123456";
    process.env.RAZORPAY_KEY_SECRET = "live_secret_xyz";
    expect(() => getRazorpayConfig()).toThrow("Razorpay live mode is disabled");

    process.env.RAZORPAY_ALLOW_LIVE = "false";
    expect(() => getRazorpayConfig()).toThrow("Razorpay live mode is disabled");
  });

  it("accepts rzp_live_* when RAZORPAY_ALLOW_LIVE is exactly true", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_live_123456";
    process.env.RAZORPAY_KEY_SECRET = "live_secret_xyz";
    process.env.RAZORPAY_ALLOW_LIVE = "true";
    expect(getRazorpayConfig()).toEqual({
      keyId: "rzp_live_123456",
      keySecret: "live_secret_xyz",
      mode: "live",
    });
  });

  it("rejects rzp_test_* when RAZORPAY_ALLOW_LIVE is true", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_123456";
    process.env.RAZORPAY_KEY_SECRET = "test_secret_xyz";
    process.env.RAZORPAY_ALLOW_LIVE = "true";
    expect(() => getRazorpayConfig()).toThrow(
      "Razorpay live mode requires live credentials",
    );
  });

  it("rejects malformed prefixes and empty suffixes", () => {
    process.env.RAZORPAY_KEY_SECRET = "some_secret";

    for (const badKey of [
      "rzp_test_",
      "rzp_live_",
      "RZP_TEST_123",
      "RZP_LIVE_123",
      "placeholder_key",
      "pk_test_123",
    ]) {
      process.env.RAZORPAY_KEY_ID = badKey;
      expect(() => getRazorpayConfig(), badKey).toThrow(
        "Invalid Razorpay key ID format",
      );
    }
  });

  it("rejects missing secrets and a secret identical to the key ID without leaking secrets", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_123456";
    expect(() => getRazorpayConfig()).toThrow("Razorpay is not configured");

    process.env.RAZORPAY_KEY_SECRET = "rzp_test_123456";
    try {
      getRazorpayConfig();
      expect.unreachable("should throw");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toBe("Razorpay credentials are invalid");
      expect(msg).not.toContain("rzp_test_123456");
    }
  });
});

describe("HMAC signature verification", () => {
  it("validates checkout and webhook signatures timing-safely and rejects invalid ones", () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_123456";
    process.env.RAZORPAY_KEY_SECRET = "checkout_sec";
    process.env.RAZORPAY_WEBHOOK_SECRET = "webhook_sec";

    const checkoutSig = hmac("checkout_sec", "order_1|pay_1");
    expect(
      verifyCheckoutSignature({
        razorpayOrderId: "order_1",
        razorpayPaymentId: "pay_1",
        signature: checkoutSig,
      }),
    ).toBe(true);
    expect(
      verifyCheckoutSignature({
        razorpayOrderId: "order_1",
        razorpayPaymentId: "pay_2",
        signature: checkoutSig,
      }),
    ).toBe(false);

    const raw = '{"event":"payment.captured"}';
    const whSig = hmac("webhook_sec", raw);
    expect(verifyWebhookSignature(raw, whSig)).toBe(true);
    expect(verifyWebhookSignature(raw + " ", whSig)).toBe(false);
    expect(verifyWebhookSignature(raw, "bad")).toBe(false);
    expect(hmacMatches("webhook_sec", raw, whSig)).toBe(true);
    expect(hmacMatches("", raw, whSig)).toBe(false);
  });
});

describe("webhook secret separation", () => {
  const payload = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_1",
          order_id: "order_1",
          amount: 1000,
          currency: "INR",
          status: "captured",
        },
      },
    },
  });

  const makeReq = (secret: string) =>
    new Request("http://localhost/api/payments/razorpay/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-razorpay-signature": hmac(secret, payload),
        "x-razorpay-event-id": "evt_1",
      },
      body: payload,
    });

  it("fails closed with 503 when test and customer webhook secrets are identical", async () => {
    process.env.RAZORPAY_TEST_WEBHOOK_SECRET = "same_secret";
    process.env.RAZORPAY_WEBHOOK_SECRET = "same_secret";
    process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED = "true";

    expect(getWebhookSecrets()).toEqual({
      ok: false,
      reason: "secrets_identical",
    });

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(makeReq("same_secret"));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ error: "Webhook not configured" });
    expect(JSON.stringify(body)).not.toContain("same_secret");
    expect(testModel.findOne).not.toHaveBeenCalled();
    expect(orderModel.find).not.toHaveBeenCalled();
  });

  it("routes distinct test and customer webhook secrets to their respective handlers", async () => {
    process.env.RAZORPAY_TEST_WEBHOOK_SECRET = "admin_test_secret";
    process.env.RAZORPAY_WEBHOOK_SECRET = "live_customer_secret";
    process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED = "true";

    expect(getWebhookSecrets()).toEqual({
      ok: true,
      testSecret: "admin_test_secret",
      customerSecret: "live_customer_secret",
    });

    testModel.findOne.mockResolvedValue(null);
    orderModel.find.mockResolvedValue([]);

    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");

    // Admin test secret -> hits RazorpayTestPayment, never Order.
    const testRes = await POST(makeReq("admin_test_secret"));
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toMatchObject({ ok: true, test: true });
    expect(testModel.findOne).toHaveBeenCalledTimes(1);
    expect(orderModel.find).not.toHaveBeenCalled();

    vi.clearAllMocks();
    orderModel.find.mockResolvedValue([]);

    // Customer secret -> hits Order lookup, never RazorpayTestPayment.
    const custRes = await POST(makeReq("live_customer_secret"));
    expect(custRes.status).toBe(200);
    expect(await custRes.json()).toEqual({ ok: true, ignored: true });
    expect(orderModel.find).toHaveBeenCalled();
    expect(testModel.findOne).not.toHaveBeenCalled();
  });
});
