import { getWebhookSecrets, hmacMatches } from "./config";

/** Fixed server-side amount for admin LIVE test payments (₹1.00 = 100 paise). Never client-supplied. */
export const ADMIN_LIVE_TEST_AMOUNT_PAISE = 100;
export const ADMIN_LIVE_TEST_CURRENCY = "INR";

const LIVE_KEY_PREFIX = "rzp_live_";

export type AdminLiveTestConfig =
  | {
      ok: true;
      keyId: string;
      keySecret: string;
      webhookSecretConfigured: boolean;
    }
  | {
      ok: false;
      reason:
        | "live_disabled"
        | "missing_keys"
        | "invalid_key_format"
        | "test_key_rejected"
        | "invalid_credentials";
    };

type Env = Record<string, string | undefined>;

/**
 * Admin LIVE payment test configuration.
 * Requires:
 *  - RAZORPAY_ALLOW_LIVE=true
 *  - Non-empty RAZORPAY_KEY_ID starting with `rzp_live_` (with non-empty suffix)
 *  - Non-empty RAZORPAY_KEY_SECRET (distinct from key ID)
 * Test keys (`rzp_test_`) and unknown prefixes are always rejected.
 */
export function getAdminLiveTestConfig(
  env: Env = process.env,
): AdminLiveTestConfig {
  if (env.RAZORPAY_ALLOW_LIVE?.trim() !== "true") {
    return { ok: false, reason: "live_disabled" };
  }

  const keyId = env.RAZORPAY_KEY_ID?.trim() || "";
  const keySecret = env.RAZORPAY_KEY_SECRET?.trim() || "";
  if (!keyId || !keySecret) {
    return { ok: false, reason: "missing_keys" };
  }
  if (keySecret === keyId) {
    return { ok: false, reason: "invalid_credentials" };
  }
  if (keyId.startsWith("rzp_test_")) {
    return { ok: false, reason: "test_key_rejected" };
  }
  if (
    !keyId.startsWith(LIVE_KEY_PREFIX) ||
    keyId.length <= LIVE_KEY_PREFIX.length
  ) {
    return { ok: false, reason: "invalid_key_format" };
  }

  const secrets = getWebhookSecrets();
  const webhookSecretConfigured =
    secrets.ok && Boolean(secrets.customerSecret);

  return {
    ok: true,
    keyId,
    keySecret,
    webhookSecretConfigured,
  };
}

export function isAdminLiveTestAllowed(env: Env = process.env): boolean {
  return env.RAZORPAY_ALLOW_LIVE?.trim() === "true";
}

export type LiveTestPaymentStatus = "created" | "authorized" | "paid" | "failed";

/** Map a Razorpay payment status onto the LIVE test record status. Only `captured` becomes `paid`. */
export function statusFromLivePayment(
  razorpayStatus: string,
): LiveTestPaymentStatus | null {
  if (razorpayStatus === "captured") return "paid";
  if (razorpayStatus === "failed") return "failed";
  if (razorpayStatus === "authorized") return "authorized";
  return null;
}

export class LiveTestPaymentMismatchError extends Error {}

/** Throws unless the fetched/webhook payment matches the stored LIVE test record and fixed ₹1.00 (100 paise) amount. */
export function assertLiveTestPaymentMatches(
  record: { razorpayOrderId: string; amount: number; currency: string },
  payment: { order_id?: string | null; amount: number; currency: string },
) {
  if (!record.razorpayOrderId || payment.order_id !== record.razorpayOrderId) {
    throw new LiveTestPaymentMismatchError("Razorpay order mismatch");
  }
  if (
    String(record.currency).toUpperCase() !== ADMIN_LIVE_TEST_CURRENCY ||
    String(payment.currency).toUpperCase() !== ADMIN_LIVE_TEST_CURRENCY
  ) {
    throw new LiveTestPaymentMismatchError("Currency mismatch");
  }
  if (
    record.amount !== ADMIN_LIVE_TEST_AMOUNT_PAISE ||
    payment.amount !== ADMIN_LIVE_TEST_AMOUNT_PAISE
  ) {
    throw new LiveTestPaymentMismatchError("Amount mismatch");
  }
}

export function verifyLiveTestCheckoutSignature(
  secret: string,
  razorpayOrderId: string,
  razorpayPaymentId: string,
  signature: string,
): boolean {
  return hmacMatches(
    secret,
    `${razorpayOrderId}|${razorpayPaymentId}`,
    signature,
  );
}
