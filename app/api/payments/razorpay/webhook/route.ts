import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import {
  customerPaymentsEnabled,
  getWebhookSecrets,
  hmacMatches,
  type RazorpayPaymentEntity,
} from "@/lib/payments/razorpay/config";
import {
  applyCapturedRazorpayPayment,
  RazorpayDuplicatePaymentRecordedError,
  RazorpayVerificationError,
  recordRazorpayFailure,
} from "@/lib/payments/razorpay/fulfill";
import { findCustomerOrderForWebhook } from "@/lib/payments/razorpay/order-matching";
import {
  isAdminLiveTestAllowed,
  LiveTestPaymentMismatchError,
} from "@/lib/payments/razorpay/live-test-mode";
import { applyLiveTestPaymentResult } from "@/lib/payments/razorpay/live-test-payments";
import { TestPaymentMismatchError } from "@/lib/payments/razorpay/test-mode";
import { applyTestPaymentResult } from "@/lib/payments/razorpay/test-payments";

export const runtime = "nodejs";

type WebhookBody = {
  event?: string;
  payload?: {
    payment?: { entity?: RazorpayPaymentEntity };
    order?: { entity?: { id?: string; notes?: Record<string, string> | null } };
  };
};

const HANDLED_EVENTS = ["payment.captured", "payment.failed", "order.paid"];

/**
 * One endpoint, two isolated signature domains:
 *  - RAZORPAY_TEST_WEBHOOK_SECRET → admin TEST transactions only. These events
 *    can only touch RazorpayTestPayment records, never Orders, stock or email.
 *  - RAZORPAY_WEBHOOK_SECRET → customer Orders, only when customer Razorpay
 *    payments are explicitly enabled (off by default).
 */
export async function POST(req: Request) {
  const secrets = getWebhookSecrets();
  if (!secrets.ok) {
    if (secrets.reason === "secrets_identical") {
      console.error(
        "[razorpay/webhook] misconfiguration: RAZORPAY_TEST_WEBHOOK_SECRET and RAZORPAY_WEBHOOK_SECRET must be distinct",
      );
    }
    return NextResponse.json({ error: "Webhook not configured" }, { status: 503 });
  }
  const { testSecret, customerSecret } = secrets;

  // Signature must be computed over the exact raw body.
  const rawBody = await req.text();
  const signature = req.headers.get("x-razorpay-signature") || "";
  const isTest = Boolean(testSecret) && hmacMatches(testSecret, rawBody, signature);
  const isCustomer =
    !isTest && Boolean(customerSecret) && hmacMatches(customerSecret, rawBody, signature);
  if (!isTest && !isCustomer) {
    console.warn("[razorpay/webhook] invalid signature");
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  let body: WebhookBody;
  try {
    body = JSON.parse(rawBody) as WebhookBody;
  } catch {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  const event = body.event || "";
  const payment = body.payload?.payment?.entity;
  const razorpayOrderId = payment?.order_id || body.payload?.order?.entity?.id || "";
  if (!HANDLED_EVENTS.includes(event) || !payment || !razorpayOrderId) {
    return NextResponse.json({ ok: true, ignored: true });
  }

  try {
    await connectDB();

    if (isTest) {
      const eventId = req.headers.get("x-razorpay-event-id") || "";
      const result = await applyTestPaymentResult({
        razorpayOrderId,
        payment,
        source: "webhook",
        event,
        eventId,
      });
      console.info("[razorpay/webhook] test event", {
        event,
        found: result.found,
        duplicate: result.found ? result.duplicate : false,
      });
      return NextResponse.json({
        ok: true,
        test: true,
        ignored: !result.found,
        duplicate: result.found ? result.duplicate : false,
      });
    }

    // Live webhook domain (`RAZORPAY_WEBHOOK_SECRET`):
    // Check trusted server-side `razorpay_live_test_payments` first (by unique
    // razorpayOrderId, never untrusted notes) when LIVE mode is allowed.
    // Matching admin LIVE test events are handled in complete isolation and
    // never touch customer Orders, stock, carts, or customer emails.
    if (isAdminLiveTestAllowed()) {
      const eventId = req.headers.get("x-razorpay-event-id") || "";
      const liveTestResult = await applyLiveTestPaymentResult({
        razorpayOrderId,
        payment,
        source: "webhook",
        event,
        eventId,
      });
      if (liveTestResult.found) {
        console.info("[razorpay/webhook] live test event", {
          event,
          found: true,
          duplicate: liveTestResult.duplicate,
        });
        return NextResponse.json({
          ok: true,
          liveTest: true,
          ignored: false,
          duplicate: liveTestResult.duplicate,
        });
      }
    }

    // Customer Orders: ignored entirely unless explicitly enabled.
    if (!customerPaymentsEnabled()) {
      return NextResponse.json({ ok: true, ignored: true });
    }

    const notesOrderId =
      (typeof payment.notes?.orderId === "string" && payment.notes.orderId.trim()) ||
      (typeof body.payload?.order?.entity?.notes?.orderId === "string" &&
        body.payload.order.entity.notes.orderId.trim()) ||
      "";
    const match = await findCustomerOrderForWebhook({
      razorpayOrderId,
      notesOrderId,
    });
    if (match.ambiguous) {
      console.error(
        "[razorpay/webhook] ambiguous Razorpay order match — refusing to fulfil",
        {
          event,
          matchedOrderCount: match.matchedCount,
        },
      );
      return NextResponse.json({ ok: true, rejected: true, ambiguous: true });
    }
    if (!match.order) {
      return NextResponse.json({ ok: true, ignored: true });
    }
    const order = match.order;

    if (event === "payment.failed") {
      const changed = await recordRazorpayFailure(order, payment);
      return NextResponse.json({ ok: true, recorded: changed });
    }
    if (payment.status !== "captured") {
      return NextResponse.json({ ok: true, ignored: true });
    }
    const result = await applyCapturedRazorpayPayment(order, payment);
    return NextResponse.json({
      ok: true,
      markedPaid: result.markedPaid,
      alreadyPaid: result.alreadyPaid,
      ...(result.refundRequired ? { refundRequired: true } : {}),
    });
  } catch (error) {
    if (error instanceof RazorpayDuplicatePaymentRecordedError) {
      // Duplicate captured payment is durably persisted; safe to acknowledge.
      return NextResponse.json({
        ok: true,
        duplicatePaymentRecorded: true,
        alreadyRecorded: error.alreadyRecorded,
      });
    }
    if (
      error instanceof RazorpayVerificationError ||
      error instanceof TestPaymentMismatchError ||
      error instanceof LiveTestPaymentMismatchError
    ) {
      // Mismatch is permanent — retrying will not help.
      console.warn("[razorpay/webhook] rejected:", error.message);
      return NextResponse.json({ ok: true, rejected: true });
    }
    console.error(
      "[razorpay/webhook]",
      error instanceof Error ? error.message : "unknown",
    );
    return NextResponse.json({ error: "Processing failed" }, { status: 500 });
  }
}
