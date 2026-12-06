import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { getCartSessionId } from "@/lib/commerce";
import { Order } from "@/lib/models/Order";
import {
  createOrderAccessToken,
  issueOrderViewToken,
} from "@/lib/payments/nttdata/order-access";
import {
  customerPaymentsEnabled,
  getRazorpayClient,
  verifyCheckoutSignature,
  type RazorpayPaymentEntity,
} from "@/lib/payments/razorpay/config";
import {
  applyCapturedRazorpayPayment,
  RazorpayDuplicatePaymentRecordedError,
  RazorpayVerificationError,
} from "@/lib/payments/razorpay/fulfill";
import { orderHasRazorpayOrderId } from "@/lib/payments/razorpay/order-matching";

export const runtime = "nodejs";

async function viewToken(order: Parameters<typeof issueOrderViewToken>[0]) {
  try {
    return await issueOrderViewToken(order);
  } catch {
    return createOrderAccessToken(String(order._id), order.sessionId);
  }
}

export async function POST(req: Request) {
  // Customer Razorpay payments are disabled; only the admin test flow is live.
  if (!customerPaymentsEnabled()) {
    return NextResponse.json({ error: "Not available" }, { status: 403 });
  }
  try {
    const body = (await req.json()) as {
      orderId?: string;
      razorpay_payment_id?: string;
      razorpay_order_id?: string;
      razorpay_signature?: string;
    };
    const orderId = body.orderId?.trim() || "";
    const paymentId = body.razorpay_payment_id?.trim() || "";
    const razorpayOrderId = body.razorpay_order_id?.trim() || "";
    const signature = body.razorpay_signature?.trim() || "";
    if (!orderId || !paymentId || !razorpayOrderId || !signature) {
      return NextResponse.json({ error: "Missing payment details" }, { status: 400 });
    }

    await connectDB();
    const order = await Order.findById(orderId);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    const sessionId = await getCartSessionId();
    if (!sessionId || order.sessionId !== sessionId) {
      return NextResponse.json({ error: "Unauthorized order" }, { status: 403 });
    }

    if (
      order.status === "paid" &&
      orderHasRazorpayOrderId(order, razorpayOrderId) &&
      (!order.payment?.provider || order.payment.provider === "razorpay") &&
      order.payment?.razorpayPaymentId === paymentId
    ) {
      return NextResponse.json({
        verified: true,
        alreadyPaid: true,
        orderId: String(order._id),
        fulfillmentStatus: order.fulfillmentStatus,
        refundRequired: order.fulfillmentStatus === "refund_pending",
        access: await viewToken(order),
      });
    }

    // 1) Razorpay order id must be associated with this order (current or history).
    if (!orderHasRazorpayOrderId(order, razorpayOrderId)) {
      return NextResponse.json({ error: "Payment verification failed" }, { status: 400 });
    }

    // 2) HMAC signature (timing-safe).
    if (!verifyCheckoutSignature({ razorpayOrderId, razorpayPaymentId: paymentId, signature })) {
      console.warn("[razorpay/verify] invalid signature", { orderId });
      return NextResponse.json({ error: "Payment verification failed" }, { status: 400 });
    }

    // 3) Server-side payment lookup: amount, currency, order id and status.
    const rzp = getRazorpayClient();
    const payment = (await rzp.payments.fetch(paymentId)) as unknown as RazorpayPaymentEntity;

    if (payment.status === "authorized") {
      return NextResponse.json(
        { verified: false, pending: true, error: "Payment is awaiting capture" },
        { status: 202 },
      );
    }

    const result = await applyCapturedRazorpayPayment(order, payment);
    return NextResponse.json({
      verified: true,
      alreadyPaid: result.alreadyPaid,
      orderId: String(result.order._id),
      fulfillmentStatus: result.order.fulfillmentStatus,
      refundRequired: Boolean(result.refundRequired),
      access: await viewToken(result.order),
    });
  } catch (error) {
    if (error instanceof RazorpayDuplicatePaymentRecordedError) {
      return NextResponse.json(
        {
          verified: false,
          duplicatePayment: true,
          error:
            "Order was already paid by another payment. The duplicate payment has been recorded for review.",
        },
        { status: 409 },
      );
    }
    if (error instanceof RazorpayVerificationError) {
      console.warn("[razorpay/verify] rejected:", error.message);
      return NextResponse.json({ error: "Payment verification failed" }, { status: 400 });
    }
    console.error(
      "[razorpay/verify]",
      error instanceof Error ? error.message : "unknown",
    );
    return NextResponse.json({ error: "Payment verification failed" }, { status: 500 });
  }
}
