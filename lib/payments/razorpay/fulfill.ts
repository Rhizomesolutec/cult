import { notifyOrderPaid } from "@/lib/email/order-notifications";
import { Cart } from "@/lib/models/Cart";
import { Order, type OrderDocument } from "@/lib/models/Order";
import { Product } from "@/lib/models/Product";
import { payableAmount } from "@/lib/pricing";
import { toPaise, type RazorpayPaymentEntity } from "./config";

export type RazorpayApplyResult = {
  order: OrderDocument;
  alreadyPaid: boolean;
  markedPaid: boolean;
};

export class RazorpayVerificationError extends Error {}

/**
 * Validate a Razorpay payment entity (fetched from Razorpay's API, or taken from
 * a signature-verified webhook) against the stored order. Throws on any mismatch.
 */
export function assertPaymentMatchesOrder(
  order: OrderDocument,
  payment: RazorpayPaymentEntity,
) {
  const storedOrderId = order.payment?.razorpayOrderId || "";
  if (!storedOrderId || payment.order_id !== storedOrderId) {
    throw new RazorpayVerificationError("Razorpay order mismatch");
  }
  if (String(payment.currency).toUpperCase() !== "INR") {
    throw new RazorpayVerificationError("Currency mismatch");
  }
  if (payment.amount !== toPaise(payableAmount(order))) {
    throw new RazorpayVerificationError("Amount mismatch");
  }
}

/**
 * Idempotently mark an order paid from a VERIFIED, CAPTURED Razorpay payment.
 * Stock decrement + confirmation email run only for the single request that wins
 * the atomic pending→paid claim.
 */
export async function applyCapturedRazorpayPayment(
  order: OrderDocument,
  payment: RazorpayPaymentEntity,
): Promise<RazorpayApplyResult> {
  if (order.status === "paid") {
    return { order, alreadyPaid: true, markedPaid: false };
  }

  assertPaymentMatchesOrder(order, payment);
  if (payment.status !== "captured") {
    throw new RazorpayVerificationError("Payment is not captured");
  }

  for (const item of order.items) {
    const product = await Product.findById(item.productId);
    if (!product || product.stock < item.quantity) {
      await Order.updateOne(
        { _id: order._id, status: { $ne: "paid" } },
        {
          $set: {
            status: "failed",
            fulfillmentStatus: "cancelled",
            "payment.razorpayPaymentId": payment.id,
            "payment.lastStatusCode": "stock_changed",
            "payment.lastStatusMessage":
              "Stock changed after payment — contact support",
          },
        },
      );
      console.error("[razorpay/fulfill] stock changed after captured payment", {
        orderId: String(order._id),
      });
      throw new RazorpayVerificationError(
        "Stock changed — cannot fulfill paid order",
      );
    }
  }

  const now = new Date();
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, status: { $in: ["pending_payment", "failed"] } },
    {
      $set: {
        status: "paid",
        fulfillmentStatus: "confirmed",
        "payment.provider": "razorpay",
        "payment.razorpayPaymentId": payment.id,
        "payment.gatewayPaymentId": payment.id,
        "payment.lastStatusCode": "captured",
        "payment.lastStatusMessage": "Payment captured",
        "payment.paidAt": now,
        "payment.verifiedAt": now,
      },
    },
    { new: true },
  );

  if (!claimed) {
    const current = (await Order.findById(order._id)) as OrderDocument | null;
    if (current?.status === "paid") {
      return { order: current, alreadyPaid: true, markedPaid: false };
    }
    throw new RazorpayVerificationError(
      "Could not claim order for payment fulfillment",
    );
  }

  for (const item of claimed.items) {
    await Product.updateOne(
      { _id: item.productId, stock: { $gte: item.quantity } },
      { $inc: { stock: -item.quantity } },
    );
  }

  await Cart.findOneAndUpdate({ sessionId: claimed.sessionId }, { items: [] });

  // Email problems must never undo a verified payment or re-run stock changes.
  try {
    await notifyOrderPaid(claimed);
  } catch (error) {
    console.error(
      "[razorpay/fulfill] post-payment notification failed",
      error instanceof Error ? error.message : "unknown",
    );
  }

  const refreshed = (await Order.findById(claimed._id)) as OrderDocument;
  return { order: refreshed, alreadyPaid: false, markedPaid: true };
}

/**
 * Record a failed payment attempt. Never touches an order that is already paid
 * (delayed failure events must not downgrade a verified success).
 */
export async function recordRazorpayFailure(
  order: OrderDocument,
  payment: RazorpayPaymentEntity,
): Promise<boolean> {
  if (!order.payment?.razorpayOrderId || payment.order_id !== order.payment.razorpayOrderId) {
    return false;
  }
  const res = await Order.updateOne(
    { _id: order._id, status: "pending_payment" },
    {
      $set: {
        status: "failed",
        fulfillmentStatus: "cancelled",
        "payment.lastStatusCode": "failed",
        "payment.lastStatusMessage": "Payment failed",
      },
    },
  );
  return res.modifiedCount > 0;
}
