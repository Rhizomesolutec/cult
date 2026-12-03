import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi, beforeEach } from "vitest";

// ---- pure logic -----------------------------------------------------------
import {
  ADMIN_TEST_AMOUNT_PAISE,
  assertTestPaymentMatches,
  getAdminTestConfig,
  nextTestStatus,
  statusFromPayment,
  TestPaymentMismatchError,
  verifyTestCheckoutSignature,
  verifyTestWebhookSignature,
} from "@/lib/payments/razorpay/test-mode";

const hmac = (secret: string, msg: string) =>
  createHmac("sha256", secret).update(msg).digest("hex");

describe("admin test config", () => {
  const base = {
    RAZORPAY_ADMIN_TEST_ENABLED: "true",
    RAZORPAY_TEST_KEY_ID: "rzp_test_abc",
    RAZORPAY_TEST_KEY_SECRET: "sec",
  };
  it("is disabled unless the flag is exactly true", () => {
    expect(getAdminTestConfig({ ...base, RAZORPAY_ADMIN_TEST_ENABLED: "false" })).toEqual({ ok: false, reason: "disabled" });
    expect(getAdminTestConfig({ ...base, RAZORPAY_ADMIN_TEST_ENABLED: undefined })).toEqual({ ok: false, reason: "disabled" });
  });
  it("accepts test keys", () => {
    expect(getAdminTestConfig(base)).toMatchObject({ ok: true, keyId: "rzp_test_abc" });
  });
  it("rejects live keys (dedicated and fallback)", () => {
    expect(getAdminTestConfig({ ...base, RAZORPAY_TEST_KEY_ID: "rzp_live_abc" })).toEqual({ ok: false, reason: "live_key_rejected" });
    expect(
      getAdminTestConfig({
        RAZORPAY_ADMIN_TEST_ENABLED: "true",
        RAZORPAY_KEY_ID: "rzp_live_abc",
        RAZORPAY_KEY_SECRET: "x",
      }),
    ).toEqual({ ok: false, reason: "live_key_rejected" });
  });
  it("requires keys", () => {
    expect(getAdminTestConfig({ RAZORPAY_ADMIN_TEST_ENABLED: "true" })).toEqual({ ok: false, reason: "missing_keys" });
  });
  it("falls back to the generic pair only when it is a test key", () => {
    expect(
      getAdminTestConfig({
        RAZORPAY_ADMIN_TEST_ENABLED: "true",
        RAZORPAY_KEY_ID: "rzp_test_x",
        RAZORPAY_KEY_SECRET: "s",
      }),
    ).toMatchObject({ ok: true, keyId: "rzp_test_x" });
  });
});

describe("signatures", () => {
  it("accepts a valid checkout signature and rejects invalid ones", () => {
    const sig = hmac("sec", "order_1|pay_1");
    expect(verifyTestCheckoutSignature("sec", "order_1", "pay_1", sig)).toBe(true);
    expect(verifyTestCheckoutSignature("sec", "order_1", "pay_2", sig)).toBe(false);
    expect(verifyTestCheckoutSignature("wrong", "order_1", "pay_1", sig)).toBe(false);
    expect(verifyTestCheckoutSignature("sec", "order_1", "pay_1", "short")).toBe(false);
    expect(verifyTestCheckoutSignature("sec", "order_1", "pay_1", "")).toBe(false);
  });
  it("verifies webhook signatures over the exact raw body", () => {
    const raw = '{"event":"payment.captured"}';
    const sig = hmac("whsec", raw);
    expect(verifyTestWebhookSignature("whsec", raw, sig)).toBe(true);
    expect(verifyTestWebhookSignature("whsec", raw + " ", sig)).toBe(false);
    expect(verifyTestWebhookSignature("other", raw, sig)).toBe(false);
    expect(verifyTestWebhookSignature("", raw, sig)).toBe(false);
  });
});

describe("amount / order validation and status rules", () => {
  const record = { razorpayOrderId: "order_1", amount: ADMIN_TEST_AMOUNT_PAISE, currency: "INR" };
  it("accepts a matching payment", () => {
    expect(() => assertTestPaymentMatches(record, { order_id: "order_1", amount: 1000, currency: "INR" })).not.toThrow();
  });
  it("rejects wrong amount, currency, or order", () => {
    expect(() => assertTestPaymentMatches(record, { order_id: "order_1", amount: 999, currency: "INR" })).toThrow(TestPaymentMismatchError);
    expect(() => assertTestPaymentMatches(record, { order_id: "order_1", amount: 1000, currency: "USD" })).toThrow(TestPaymentMismatchError);
    expect(() => assertTestPaymentMatches(record, { order_id: "order_2", amount: 1000, currency: "INR" })).toThrow(TestPaymentMismatchError);
  });
  it("never downgrades a paid test payment", () => {
    expect(nextTestStatus("paid", "failed")).toBe("paid");
    expect(nextTestStatus("paid", "authorized")).toBe("paid");
    expect(nextTestStatus("created", "paid")).toBe("paid");
    expect(nextTestStatus("failed", "paid")).toBe("paid");
  });
  it("only captured counts as paid", () => {
    expect(statusFromPayment("captured")).toBe("paid");
    expect(statusFromPayment("authorized")).toBe("authorized");
    expect(statusFromPayment("created")).toBeNull();
  });
});

// ---- route-level tests (mocked I/O) ----------------------------------------
const requireAdmin = vi.fn();
vi.mock("@/lib/admin-auth", () => ({ requireAdmin: () => requireAdmin() }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn(async () => undefined) }));

const rzpCreate = vi.fn();
vi.mock("razorpay", () => ({
  default: class {
    orders = { create: rzpCreate, fetchPayments: vi.fn() };
    payments = { fetch: vi.fn() };
  },
}));

const testModel = {
  create: vi.fn(),
  findOne: vi.fn(),
  findById: vi.fn(),
  updateOne: vi.fn(),
};
vi.mock("@/lib/models/RazorpayTestPayment", () => ({ RazorpayTestPayment: testModel }));

const orderModel = { findOne: vi.fn(), updateOne: vi.fn(), findOneAndUpdate: vi.fn(), findById: vi.fn() };
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
const productModel = { findById: vi.fn(), updateOne: vi.fn() };
vi.mock("@/lib/models/Product", () => ({ Product: productModel }));
const notifyOrderPaid = vi.fn();
vi.mock("@/lib/email/order-notifications", () => ({ notifyOrderPaid }));
vi.mock("@/lib/models/Cart", () => ({ Cart: { findOneAndUpdate: vi.fn() } }));

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RAZORPAY_ADMIN_TEST_ENABLED = "true";
  process.env.RAZORPAY_TEST_KEY_ID = "rzp_test_abc";
  process.env.RAZORPAY_TEST_KEY_SECRET = "sec";
  process.env.RAZORPAY_TEST_WEBHOOK_SECRET = "testwh";
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  delete process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED;
});

describe("admin-only access", () => {
  it("rejects unauthenticated users on every admin test endpoint", async () => {
    requireAdmin.mockResolvedValue(null);
    const overview = await import("@/app/api/admin/razorpay-test/route");
    const create = await import("@/app/api/admin/razorpay-test/create/route");
    const verify = await import("@/app/api/admin/razorpay-test/verify/route");

    expect((await overview.GET()).status).toBe(401);
    expect((await create.POST()).status).toBe(401);
    expect((await verify.POST(new Request("http://x", { method: "POST", body: "{}" }))).status).toBe(401);
    expect(rzpCreate).not.toHaveBeenCalled();
    expect(testModel.create).not.toHaveBeenCalled();
  });

  it("lets an admin create a TEST order with the fixed server amount", async () => {
    requireAdmin.mockResolvedValue({ username: "admin" });
    rzpCreate.mockResolvedValue({ id: "order_T1" });
    const create = await import("@/app/api/admin/razorpay-test/create/route");
    const res = await create.POST();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ razorpayOrderId: "order_T1", amount: 1000, currency: "INR" });
    expect(JSON.stringify(body)).not.toContain("sec");
    expect(rzpCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 1000, currency: "INR" }));
    expect(testModel.create).toHaveBeenCalledWith(expect.objectContaining({ label: "TEST" }));
  });

  it("refuses initiation when disabled or when a live key is configured", async () => {
    requireAdmin.mockResolvedValue({ username: "admin" });
    const create = await import("@/app/api/admin/razorpay-test/create/route");

    process.env.RAZORPAY_ADMIN_TEST_ENABLED = "false";
    expect((await create.POST()).status).toBe(400);

    process.env.RAZORPAY_ADMIN_TEST_ENABLED = "true";
    process.env.RAZORPAY_TEST_KEY_ID = "rzp_live_abc";
    expect((await create.POST()).status).toBe(400);
    expect(rzpCreate).not.toHaveBeenCalled();
  });

  it("rejects an invalid checkout signature without touching records", async () => {
    requireAdmin.mockResolvedValue({ username: "admin" });
    testModel.findOne.mockResolvedValue({ razorpayOrderId: "order_T1", amount: 1000, currency: "INR", status: "created", processedEventIds: [] });
    const verify = await import("@/app/api/admin/razorpay-test/verify/route");
    const res = await verify.POST(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({ razorpay_order_id: "order_T1", razorpay_payment_id: "pay_1", razorpay_signature: "bad" }),
      }),
    );
    expect(res.status).toBe(400);
    expect(testModel.updateOne).not.toHaveBeenCalled();
  });
});

describe("customer Razorpay stays disabled", () => {
  it("customer create-order/verify/status return 403 by default", async () => {
    const co = await import("@/app/api/payments/razorpay/create-order/route");
    const vf = await import("@/app/api/payments/razorpay/verify/route");
    const st = await import("@/app/api/payments/razorpay/status/route");
    const mk = () => new Request("http://x", { method: "POST", body: JSON.stringify({ orderId: "1" }) });
    expect((await co.POST(mk())).status).toBe(403);
    expect((await vf.POST(mk())).status).toBe(403);
    expect((await st.POST(mk())).status).toBe(403);
    expect(orderModel.findOne).not.toHaveBeenCalled();
  });
});

function webhookReq(raw: string, secret: string, eventId = "evt_1") {
  return new Request("http://x/api/payments/razorpay/webhook", {
    method: "POST",
    headers: { "x-razorpay-signature": hmac(secret, raw), "x-razorpay-event-id": eventId },
    body: raw,
  });
}
const capturedBody = JSON.stringify({
  event: "payment.captured",
  payload: { payment: { entity: { id: "pay_1", order_id: "order_T1", amount: 1000, currency: "INR", status: "captured" } } },
});

describe("webhook", () => {
  it("rejects an invalid signature", async () => {
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(webhookReq(capturedBody, "not-the-secret"));
    expect(res.status).toBe(400);
    expect(testModel.findOne).not.toHaveBeenCalled();
  });

  it("test-signed events only touch the TEST record — never orders, stock or email", async () => {
    const rec = { _id: "r1", razorpayOrderId: "order_T1", amount: 1000, currency: "INR", status: "created", processedEventIds: [] as string[] };
    testModel.findOne.mockResolvedValue(rec);
    testModel.findById.mockResolvedValue({ ...rec, status: "paid" });
    testModel.updateOne.mockResolvedValue({ modifiedCount: 1 });
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(webhookReq(capturedBody, "testwh"));
    expect(res.status).toBe(200);
    expect(testModel.updateOne).toHaveBeenCalledTimes(1);
    expect(orderModel.findOne).not.toHaveBeenCalled();
    expect(orderModel.updateOne).not.toHaveBeenCalled();
    expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(productModel.updateOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("skips a replayed event id (idempotent)", async () => {
    testModel.findOne.mockResolvedValue({ _id: "r1", razorpayOrderId: "order_T1", amount: 1000, currency: "INR", status: "paid", processedEventIds: ["evt_1"], webhook: {} });
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(webhookReq(capturedBody, "testwh", "evt_1"));
    expect((await res.json()).duplicate).toBe(true);
    expect(testModel.updateOne).not.toHaveBeenCalled();
  });

  it("a wrong amount is rejected without changing the record", async () => {
    testModel.findOne.mockResolvedValue({ _id: "r1", razorpayOrderId: "order_T1", amount: 5000, currency: "INR", status: "created", processedEventIds: [] });
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(webhookReq(capturedBody, "testwh"));
    expect((await res.json()).rejected).toBe(true);
    expect(testModel.updateOne).not.toHaveBeenCalled();
  });

  it("customer-signed events are ignored while customer payments are disabled", async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = "livewh";
    const { POST } = await import("@/app/api/payments/razorpay/webhook/route");
    const res = await POST(webhookReq(capturedBody, "livewh"));
    expect((await res.json()).ignored).toBe(true);
    expect(orderModel.findOne).not.toHaveBeenCalled();
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });
});

describe("isolation (static)", () => {
  it("test-payment modules never import Order, Product, Cart or email code", () => {
    for (const f of [
      "lib/payments/razorpay/test-payments.ts",
      "lib/payments/razorpay/test-mode.ts",
      "lib/models/RazorpayTestPayment.ts",
      "app/api/admin/razorpay-test/route.ts",
      "app/api/admin/razorpay-test/create/route.ts",
      "app/api/admin/razorpay-test/verify/route.ts",
    ]) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/models\/(Order|Product|Cart)|lib\/email|fulfill/);
    }
  });
  it("the public checkout page has no Razorpay code", () => {
    expect(readFileSync("app/checkout/page.tsx", "utf8")).not.toMatch(/razorpay/i);
  });
});
