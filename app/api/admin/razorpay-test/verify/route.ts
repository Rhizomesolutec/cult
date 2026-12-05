import { NextResponse } from "next/server";
import Razorpay from "razorpay";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import { RazorpayTestPayment } from "@/lib/models/RazorpayTestPayment";
import {
  applyTestPaymentResult,
  toAdminView,
  type TestPaymentEntity,
} from "@/lib/payments/razorpay/test-payments";
import {
  getAdminTestConfig,
  TestPaymentMismatchError,
  verifyTestCheckoutSignature,
} from "@/lib/payments/razorpay/test-mode";

export const runtime = "nodejs";

/** Admin-only: verify a TEST checkout result (signature + Razorpay server lookup). */
export async function POST(req: Request) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const cfg = getAdminTestConfig();
  if (!cfg.ok) {
    return NextResponse.json({ error: "Admin test payments are not enabled" }, { status: 400 });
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
      return NextResponse.json({ error: "Missing payment details" }, { status: 400 });
    }

    await connectDB();
    const record = await RazorpayTestPayment.findOne({ razorpayOrderId: orderId });
    if (!record) {
      return NextResponse.json({ error: "Unknown test order" }, { status: 404 });
    }

    if (!verifyTestCheckoutSignature(cfg.keySecret, orderId, paymentId, signature)) {
      console.warn("[admin/razorpay-test/verify] invalid signature");
      return NextResponse.json({ error: "Signature verification failed" }, { status: 400 });
    }

    const rzp = new Razorpay({ key_id: cfg.keyId, key_secret: cfg.keySecret });
    const payment = (await rzp.payments.fetch(paymentId)) as unknown as TestPaymentEntity;

    const result = await applyTestPaymentResult({
      razorpayOrderId: orderId,
      payment,
      source: "browser",
    });
    if (!result.found) {
      return NextResponse.json({ error: "Unknown test order" }, { status: 404 });
    }
    return NextResponse.json({
      verified: result.record.status === "paid",
      payment: toAdminView(result.record),
    });
  } catch (error) {
    if (error instanceof TestPaymentMismatchError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error(
      "[admin/razorpay-test/verify]",
      error instanceof Error ? error.message : "unknown",
    );
    return NextResponse.json({ error: "Verification failed" }, { status: 500 });
  }
}
