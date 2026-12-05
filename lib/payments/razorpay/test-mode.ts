import { hmacMatches } from "./config";

/** Fixed server-side amount for admin test payments (₹10). Never client-supplied. */
export const ADMIN_TEST_AMOUNT_PAISE = 1000;
export const ADMIN_TEST_CURRENCY = "INR";
export const RAZORPAY_TEST_DOCS_URL =
  "https://razorpay.com/docs/payments/payments/test-card-upi-details/";

export type AdminTestConfig =
  | {
      ok: true;
      keyId: string;
      keySecret: string;
      webhookSecret: string;
    }
  | {
      ok: false;
      reason: "disabled" | "missing_keys" | "live_key_rejected";
    };

type Env = Record<string, string | undefined>;

/**
 * Admin test-mode configuration. Requires RAZORPAY_ADMIN_TEST_ENABLED=true and a
 * Razorpay TEST key (rzp_test_). Live keys are always rejected. Dedicated
 * RAZORPAY_TEST_* variables win; the generic RAZORPAY_KEY_* pair is only used as
 * a fallback and is still subject to the rzp_test_ check.
 */
export function getAdminTestConfig(env: Env = process.env): AdminTestConfig {
  if (env.RAZORPAY_ADMIN_TEST_ENABLED?.trim() !== "true") {
    return { ok: false, reason: "disabled" };
  }
  const dedicatedId = env.RAZORPAY_TEST_KEY_ID?.trim() || "";
  const keyId = dedicatedId || env.RAZORPAY_KEY_ID?.trim() || "";
  const keySecret = dedicatedId
    ? env.RAZORPAY_TEST_KEY_SECRET?.trim() || ""
    : env.RAZORPAY_KEY_SECRET?.trim() || "";
  if (!keyId || !keySecret) return { ok: false, reason: "missing_keys" };
  if (!keyId.startsWith("rzp_test_")) {
    return { ok: false, reason: "live_key_rejected" };
  }
  return {
    ok: true,
    keyId,
    keySecret,
    webhookSecret: env.RAZORPAY_TEST_WEBHOOK_SECRET?.trim() || "",
  };
}

export type TestPaymentStatus = "created" | "authorized" | "paid" | "failed";

/** Map a Razorpay payment status onto the test record status. */
export function statusFromPayment(razorpayStatus: string): TestPaymentStatus | null {
  if (razorpayStatus === "captured") return "paid";
  if (razorpayStatus === "failed") return "failed";
  if (razorpayStatus === "authorized") return "authorized";
  return null;
}

/** "paid" is terminal; nothing may downgrade it. */
export function nextTestStatus(
  current: TestPaymentStatus,
  incoming: TestPaymentStatus,
): TestPaymentStatus {
  if (current === "paid") return "paid";
  if (current === "authorized" && incoming === "created") return current;
  return incoming;
}

export class TestPaymentMismatchError extends Error {}

/** Throws unless the payment matches the stored test record exactly. */
export function assertTestPaymentMatches(
  record: { razorpayOrderId: string; amount: number; currency: string },
  payment: { order_id?: string | null; amount: number; currency: string },
) {
  if (!record.razorpayOrderId || payment.order_id !== record.razorpayOrderId) {
    throw new TestPaymentMismatchError("Razorpay order mismatch");
  }
  if (String(payment.currency).toUpperCase() !== record.currency) {
    throw new TestPaymentMismatchError("Currency mismatch");
  }
  if (payment.amount !== record.amount) {
    throw new TestPaymentMismatchError("Amount mismatch");
  }
}

export function verifyTestCheckoutSignature(
  secret: string,
  razorpayOrderId: string,
  razorpayPaymentId: string,
  signature: string,
): boolean {
  return hmacMatches(secret, `${razorpayOrderId}|${razorpayPaymentId}`, signature);
}

export function verifyTestWebhookSignature(
  secret: string,
  rawBody: string,
  signature: string,
): boolean {
  return hmacMatches(secret, rawBody, signature);
}
