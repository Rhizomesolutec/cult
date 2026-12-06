import Razorpay from "razorpay";
import { createHmac, timingSafeEqual } from "crypto";

/** Minimal shape of the Razorpay payment entity fields we rely on. */
export type RazorpayPaymentEntity = {
  id: string;
  order_id?: string | null;
  amount: number;
  currency: string;
  status: string;
  error_description?: string | null;
  notes?: Record<string, string> | null;
};

export type RazorpayConfig = {
  keyId: string;
  keySecret: string;
  mode: "test" | "live";
};

const TEST_KEY_PREFIX = "rzp_test_";
const LIVE_KEY_PREFIX = "rzp_live_";

/**
 * Server-only Razorpay credentials with strict mode enforcement:
 * - Only valid, non-empty `rzp_test_*` or `rzp_live_*` key IDs are accepted.
 * - When `RAZORPAY_ALLOW_LIVE` is not `"true"`, only `rzp_test_*` is accepted.
 * - When `RAZORPAY_ALLOW_LIVE` is `"true"`, only `rzp_live_*` is accepted.
 * - Secrets are never included in error messages.
 */
export function getRazorpayConfig(): RazorpayConfig {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim() || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || "";
  if (!keyId || !keySecret) {
    throw new Error("Razorpay is not configured");
  }
  if (keySecret === keyId) {
    throw new Error("Razorpay credentials are invalid");
  }

  const isTestKey =
    keyId.startsWith(TEST_KEY_PREFIX) && keyId.length > TEST_KEY_PREFIX.length;
  const isLiveKey =
    keyId.startsWith(LIVE_KEY_PREFIX) && keyId.length > LIVE_KEY_PREFIX.length;
  if (!isTestKey && !isLiveKey) {
    throw new Error("Invalid Razorpay key ID format");
  }

  const allowLive = process.env.RAZORPAY_ALLOW_LIVE?.trim() === "true";
  if (!allowLive && isLiveKey) {
    throw new Error("Razorpay live mode is disabled");
  }
  if (allowLive && isTestKey) {
    throw new Error("Razorpay live mode requires live credentials");
  }

  return { keyId, keySecret, mode: allowLive ? "live" : "test" };
}

export function getRazorpayClient(): Razorpay {
  const { keyId, keySecret } = getRazorpayConfig();
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
}

/** INR rupees → integer paise (₹100 → 10000), avoiding float drift. */
export function toPaise(rupees: number): number {
  return Math.round(rupees * 100);
}

export function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** HMAC_SHA256(order_id|payment_id, key_secret), timing-safe compare. */
export function verifyCheckoutSignature(input: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  signature: string;
}): boolean {
  const { keySecret } = getRazorpayConfig();
  const expected = createHmac("sha256", keySecret)
    .update(`${input.razorpayOrderId}|${input.razorpayPaymentId}`)
    .digest("hex");
  return safeEqualHex(expected, input.signature.trim());
}

/** Webhook signature: HMAC_SHA256(raw body, webhook secret). */
export function verifyWebhookSignature(
  rawBody: string,
  signature: string,
): boolean {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || "";
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqualHex(expected, signature.trim());
}

/** Hex HMAC-SHA256 of message with secret, compared timing-safely. */
export function hmacMatches(
  secret: string,
  message: string,
  signature: string,
): boolean {
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(message).digest("hex");
  return safeEqualHex(expected, signature.trim());
}

/**
 * Customer-facing Razorpay payments (Order-based flow) stay OFF unless this is
 * explicitly set. The public site keeps its WhatsApp checkout.
 */
export function customerPaymentsEnabled(): boolean {
  return process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED?.trim() === "true";
}

export type RazorpayWebhookSecretsResult =
  | { ok: true; testSecret: string; customerSecret: string }
  | { ok: false; reason: "unconfigured" | "secrets_identical" };

/**
 * Read and validate admin-test and customer webhook secrets.
 * Fails closed when both are non-empty and identical so customer events can
 * never be silently routed into the admin-test handler.
 */
export function getWebhookSecrets(): RazorpayWebhookSecretsResult {
  const testSecret = process.env.RAZORPAY_TEST_WEBHOOK_SECRET?.trim() || "";
  const customerSecret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || "";
  if (!testSecret && !customerSecret) {
    return { ok: false, reason: "unconfigured" };
  }
  if (testSecret && customerSecret && testSecret === customerSecret) {
    return { ok: false, reason: "secrets_identical" };
  }
  return { ok: true, testSecret, customerSecret };
}

export function isWebhookConfigured(): boolean {
  return Boolean(process.env.RAZORPAY_WEBHOOK_SECRET?.trim());
}
