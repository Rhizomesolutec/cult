import { NextResponse } from "next/server";
import Razorpay from "razorpay";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import { RazorpayLiveTestPayment } from "@/lib/models/RazorpayLiveTestPayment";
import {
  getAdminLiveTestConfig,
  LiveTestPaymentMismatchError,
  verifyLiveTestCheckoutSignature,
} from "@/lib/payments/razorpay/live-test-mode";
import {
  applyLiveTestPaymentResult,
  toAdminLiveTestView,
  type LiveTestPaymentEntity,
} from "@/lib/payments/razorpay/live-test-payments";

export const runtime = "nodejs";

/**
 * Admin-only: verify a ₹1.00 LIVE test checkout result.
 * Verifies the HMAC-SHA256 checkout signature AND fetches the actual payment
 * from Razorpay's API to confirm order ID, amount (100 paise), currency (INR),
 * and captured status before marking the isolated LIVE_TEST record as PAID.
 */
export async function POST(req: Request) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const cfg = getAdminLiveTestConfig();
  if (!cfg.ok) {
    return NextResponse.json(
      { error: "Admin LIVE payment test is not enabled or configured" },
      { status: 400 },
    );
  }

  try {
    const body = (await req.json()) as {
      razorpay_payment_id?: string;
      razorpay_order_id?: string;
      razorpay_signature?: string;
    };
    const paymentId = body.razorpay_payment_id?.trim() || "";
    const orderId = body.razorpay_order_id?.trim() || "";
    const signature = body.razorpay_signature?.trim() || "";
    if (!paymentId || !orderId || !signature) {
      return NextResponse.json(
        { error: "Missing payment details" },
        { status: 400 },
      );
    }

    await connectDB();
    const record = await RazorpayLiveTestPayment.findOne({
      razorpayOrderId: orderId,
    });
    if (!record) {
      return NextResponse.json(
        { error: "Unknown live test order" },
        { status: 404 },
      );
    }

    if (
      !verifyLiveTestCheckoutSignature(
        cfg.keySecret,
        orderId,
        paymentId,
        signature,
      )
    ) {
      console.warn("[admin/razorpay-live-test/verify] invalid signature");
      return NextResponse.json(
        { error: "Signature verification failed" },
        { status: 400 },
      );
    }

    const rzp = new Razorpay({ key_id: cfg.keyId, key_secret: cfg.keySecret });
    const payment = (await rzp.payments.fetch(
      paymentId,
    )) as unknown as LiveTestPaymentEntity;

    if (!payment || payment.id !== paymentId) {
      console.warn("[admin/razorpay-live-test/verify] fetched payment ID mismatch");
      return NextResponse.json(
        { error: "Payment ID mismatch" },
        { status: 400 },
      );
    }

    const result = await applyLiveTestPaymentResult({
      razorpayOrderId: orderId,
      payment,
      source: "browser",
    });
    if (!result.found) {
      return NextResponse.json(
        { error: "Unknown live test order" },
        { status: 404 },
      );
    }

    return NextResponse.json({
      verified: result.record.status === "paid",
      payment: toAdminLiveTestView(result.record),
    });
  } catch (error) {
    if (error instanceof LiveTestPaymentMismatchError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error(
      "[admin/razorpay-live-test/verify]",
      error instanceof Error ? error.message : "unknown",
    );
    return NextResponse.json(
      { error: "Verification failed" },
      { status: 500 },
    );
  }
}
