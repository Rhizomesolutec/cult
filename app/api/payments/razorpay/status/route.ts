import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { getCartSessionId } from "@/lib/commerce";
import { Order } from "@/lib/models/Order";
import { verifyOrderAccessToken } from "@/lib/payments/nttdata/order-access";
import {
  customerPaymentsEnabled,
  getRazorpayClient,
  toPaise,
  type RazorpayPaymentEntity,
} from "@/lib/payments/razorpay/config";
import {
  applyCapturedRazorpayPayment,
  RazorpayDuplicatePaymentRecordedError,
  RazorpayVerificationError,
} from "@/lib/payments/razorpay/fulfill";
import { getAssociatedRazorpayOrderIds } from "@/lib/payments/razorpay/order-matching";
import { payableAmount } from "@/lib/pricing";

export const runtime = "nodejs";

/**
 * Re-check a Razorpay order with Razorpay's server API (used by the order page's
 * "Check payment status" when the browser/webhook confirmation was missed).
 * Marks paid only for a captured payment that matches the stored order.
 */
export async function POST(req: Request) {
  // Customer Razorpay payments are disabled; only the admin test flow is live.
  if (!customerPaymentsEnabled()) {
    return NextResponse.json({ error: "Not available" }, { status: 403 });
  }
  try {
    const body = (await req.json()) as { orderId?: string; access?: string };
    const orderId = body.orderId?.trim() || "";
    if (!orderId) {
      return NextResponse.json({ error: "orderId is required" }, { status: 400 });
    }

    await connectDB();
    const order = await Order.findById(orderId);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    const sessionId = await getCartSessionId();
    const sessionOk = Boolean(sessionId && order.sessionId === sessionId);
    const accessOk = Boolean(
      body.access &&
        verifyOrderAccessToken(String(order._id), order.sessionId, body.access, order),
    );
    if (!sessionOk && !accessOk) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
    }

    const candidateOrderIds = getAssociatedRazorpayOrderIds(order);
    if (order.status !== "paid" && candidateOrderIds.length > 0) {
      const rzp = getRazorpayClient();
      const expectedAmount = toPaise(payableAmount(order));
      for (const rzpOrderId of candidateOrderIds) {
        const list = await rzp.orders.fetchPayments(rzpOrderId);
        const items = list.items as unknown as RazorpayPaymentEntity[];
        const captured = items.find((p) => p.status === "captured");
        if (!captured) continue;

        // Do not mark paid based solely on a historical ID match; payment must
        // match the exact Razorpay order ID, INR currency, and current payable amount.
        if (
          captured.order_id !== rzpOrderId ||
          String(captured.currency).toUpperCase() !== "INR" ||
          captured.amount !== expectedAmount
        ) {
          console.warn("[razorpay/status] captured payment mismatch ignored", {
            orderId: String(order._id),
          });
          continue;
        }

        await applyCapturedRazorpayPayment(order, captured);
        break;
      }
    }

    const fresh = await Order.findById(order._id);
    return NextResponse.json({
      order: {
        status: fresh?.status,
        fulfillmentStatus: fresh?.fulfillmentStatus,
      },
    });
  } catch (error) {
    if (error instanceof RazorpayDuplicatePaymentRecordedError) {
      return NextResponse.json(
        {
          duplicatePayment: true,
          error: "Order was already paid by another payment. Duplicate payment recorded for review.",
        },
        { status: 409 },
      );
    }
    if (error instanceof RazorpayVerificationError) {
      return NextResponse.json({ error: "Payment verification failed" }, { status: 400 });
    }
    console.error(
      "[razorpay/status]",
      error instanceof Error ? error.message : "unknown",
    );
    return NextResponse.json({ error: "Status check failed" }, { status: 500 });
  }
}
