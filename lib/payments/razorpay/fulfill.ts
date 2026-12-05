import { connectDB } from "@/lib/db";
import { notifyOrderPaid } from "@/lib/email/order-notifications";
import { Cart } from "@/lib/models/Cart";
import { Order, type OrderDocument } from "@/lib/models/Order";
import { Product } from "@/lib/models/Product";
import { RazorpayDuplicatePayment } from "@/lib/models/RazorpayDuplicatePayment";
import { payableAmount } from "@/lib/pricing";
import { toPaise, type RazorpayPaymentEntity } from "./config";
import { orderHasRazorpayOrderId } from "./order-matching";

export type RazorpayApplyResult = {
  order: OrderDocument;
  alreadyPaid: boolean;
  markedPaid: boolean;
  refundRequired?: boolean;
};

export class RazorpayVerificationError extends Error {}

export class RazorpayDuplicatePaymentRecordedError extends Error {
  readonly duplicatePaymentId: string;
  readonly alreadyRecorded: boolean;

  constructor(duplicatePaymentId: string, alreadyRecorded: boolean) {
    super("Duplicate captured payment recorded for manual review");
    this.duplicatePaymentId = duplicatePaymentId;
    this.alreadyRecorded = alreadyRecorded;
  }
}

class InsufficientStockError extends Error {
  readonly productId: string;
  constructor(productId: string) {
    super(`Insufficient stock for product ${productId}`);
    this.productId = productId;
  }
}

/**
 * Validate a Razorpay payment entity (fetched from Razorpay's API, or taken from
 * a signature-verified webhook) against the stored order. Throws on any mismatch.
 */
export function assertPaymentMatchesOrder(
  order: OrderDocument,
  payment: RazorpayPaymentEntity,
) {
  if (!orderHasRazorpayOrderId(order, payment.order_id)) {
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
 * Aggregate duplicate product lines by productId and sort consistently by ID
 * so concurrent multi-product transactions acquire locks in the same order.
 */
export function aggregateAndSortOrderItems(
  items: { productId: unknown; quantity: number }[],
): { productId: unknown; key: string; quantity: number }[] {
  const byId = new Map<string, { productId: unknown; key: string; quantity: number }>();
  for (const item of items) {
    const key = String(item.productId);
    const existing = byId.get(key);
    if (existing) {
      existing.quantity += item.quantity;
    } else {
      byId.set(key, { productId: item.productId, key, quantity: item.quantity });
    }
  }
  return [...byId.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function isTransactionUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; codeName?: unknown; message?: unknown };
  if (err.code === 20 || err.codeName === "IllegalOperation") return true;
  if (typeof err.message === "string") {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("transaction numbers are only allowed on a replica set") ||
      msg.includes("transactions are not supported")
    );
  }
  return false;
}

function getOriginalPaymentRef(order: OrderDocument): {
  provider: string;
  paymentId: string;
} {
  const provider = (order.payment?.provider || "").trim().toLowerCase();
  const paymentId =
    order.payment?.razorpayPaymentId?.trim() ||
    order.payment?.gatewayPaymentId?.trim() ||
    order.payment?.atomTxnId?.trim() ||
    order.payment?.bankTxnId?.trim() ||
    "";
  return { provider, paymentId };
}

function isDistinctCapturedPayment(
  order: OrderDocument,
  incomingPaymentId: string,
): boolean {
  const { provider, paymentId } = getOriginalPaymentRef(order);
  // Cross-provider: order was already paid via another gateway (e.g. nttdata).
  if (provider && provider !== "razorpay") {
    return true;
  }
  // Same provider: different payment ID (or original payment ID missing).
  if (!paymentId) {
    return true;
  }
  return paymentId !== incomingPaymentId;
}

async function verifyExistingDuplicatePaymentRecord(expected: {
  orderId: string;
  razorpayOrderId: string;
  originalProvider: string;
  originalPaymentId: string;
  duplicatePaymentId: string;
  amount: number;
  currency: string;
}): Promise<void> {
  const existing = await RazorpayDuplicatePayment.findOne({
    duplicatePaymentId: expected.duplicatePaymentId,
  });
  if (!existing) {
    throw new Error(
      "Duplicate payment record not found during context verification",
    );
  }
  const matches =
    String(existing.orderId) === expected.orderId &&
    String(existing.razorpayOrderId || "") === expected.razorpayOrderId &&
    String(existing.originalProvider || "") === expected.originalProvider &&
    String(existing.originalPaymentId || "") === expected.originalPaymentId &&
    String(existing.duplicatePaymentId || "") === expected.duplicatePaymentId &&
    existing.amount === expected.amount &&
    String(existing.currency || "").toUpperCase() === expected.currency;
  if (!matches) {
    throw new Error(
      "Existing duplicate payment record conflicts with incoming payment context",
    );
  }
}

async function recordDuplicateCapturedPayment(
  order: OrderDocument,
  payment: RazorpayPaymentEntity,
): Promise<{ alreadyRecorded: boolean }> {
  const { provider, paymentId } = getOriginalPaymentRef(order);
  const expected = {
    orderId: String(order._id),
    razorpayOrderId:
      payment.order_id || order.payment?.razorpayOrderId || "",
    originalProvider: provider || "unknown",
    originalPaymentId: paymentId,
    duplicatePaymentId: payment.id,
    amount: payment.amount,
    currency: String(payment.currency || "INR").toUpperCase(),
  };
  const now = new Date();
  try {
    const res = await RazorpayDuplicatePayment.updateOne(
      { duplicatePaymentId: expected.duplicatePaymentId },
      {
        $setOnInsert: {
          orderId: order._id,
          razorpayOrderId: expected.razorpayOrderId,
          originalProvider: expected.originalProvider,
          originalPaymentId: expected.originalPaymentId,
          duplicatePaymentId: expected.duplicatePaymentId,
          amount: expected.amount,
          currency: expected.currency,
          detectedAt: now,
          status: "pending_review",
          notes: "",
        },
      },
      { upsert: true },
    );
    if ((res.upsertedCount ?? 0) === 1) {
      return { alreadyRecorded: false };
    }
    if ((res.matchedCount ?? 0) === 1) {
      await verifyExistingDuplicatePaymentRecord(expected);
      return { alreadyRecorded: true };
    }
    throw new Error(
      "Duplicate payment upsert did not confirm insert or match",
    );
  } catch (err) {
    // Concurrent upsert on the unique duplicatePaymentId index: fetch and verify
    // the existing record matches this payment context before acknowledging.
    if (
      err &&
      typeof err === "object" &&
      (err as { code?: unknown }).code === 11000
    ) {
      await verifyExistingDuplicatePaymentRecord(expected);
      return { alreadyRecorded: true };
    }
    throw err;
  }
}

async function handleAlreadyPaidOrder(
  order: OrderDocument,
  payment: RazorpayPaymentEntity,
): Promise<RazorpayApplyResult> {
  if (isDistinctCapturedPayment(order, payment.id)) {
    const { alreadyRecorded } = await recordDuplicateCapturedPayment(
      order,
      payment,
    );
    console.error(
      "[razorpay/fulfill] distinct captured payment recorded for manual review",
      {
        orderId: String(order._id),
        alreadyRecorded,
      },
    );
    throw new RazorpayDuplicatePaymentRecordedError(payment.id, alreadyRecorded);
  }
  return {
    order,
    alreadyPaid: true,
    markedPaid: false,
    refundRequired: order.fulfillmentStatus === "refund_pending",
  };
}

/**
 * Atomically and idempotently fulfil a VERIFIED, CAPTURED Razorpay payment
 * using a MongoDB transaction on the default Mongoose connection:
 *  - Order paid claim + all aggregated/sorted Product stock decrements + Cart
 *    clearing succeed together or roll back together.
 *  - If stock is insufficient after capture, the transaction aborts (zero
 *    partial deductions) and the order is atomically recorded as
 *    `status: "paid"` + `fulfillmentStatus: "refund_pending"` with
 *    `payment.stockDeducted: false` and `payment.refundRequired: true`.
 *  - Confirmation email runs ONLY outside the transaction and ONLY when
 *    fulfilment succeeded (`fulfillmentStatus === "confirmed"`).
 *  - Never silently falls back to non-transactional fulfilment.
 */
export async function applyCapturedRazorpayPayment(
  order: OrderDocument,
  payment: RazorpayPaymentEntity,
): Promise<RazorpayApplyResult> {
  assertPaymentMatchesOrder(order, payment);
  if (payment.status !== "captured") {
    throw new RazorpayVerificationError("Payment is not captured");
  }

  if (order.status === "paid") {
    return handleAlreadyPaidOrder(order, payment);
  }

  const conn = await connectDB();
  if (!conn || typeof conn.startSession !== "function") {
    throw new Error("MongoDB transactions are required for payment fulfilment");
  }

  const session = await conn.startSession();
  let claimed: OrderDocument | null = null;
  let alreadyPaidOrder: OrderDocument | null = null;

  try {
    await session.withTransaction(async () => {
      claimed = null;
      alreadyPaidOrder = null;

      const now = new Date();
      const updated = (await Order.findOneAndUpdate(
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
            "payment.stockDeducted": true,
            "payment.refundRequired": false,
          },
        },
        { new: true, session },
      )) as OrderDocument | null;

      if (!updated) {
        const current = (await Order.findById(order._id, null, {
          session,
        })) as OrderDocument | null;
        if (current?.status === "paid") {
          alreadyPaidOrder = current;
          return;
        }
        throw new RazorpayVerificationError(
          "Could not claim order for payment fulfillment",
        );
      }

      const aggregatedItems = aggregateAndSortOrderItems(updated.items);
      for (const item of aggregatedItems) {
        const stockRes = await Product.updateOne(
          { _id: item.productId, stock: { $gte: item.quantity } },
          { $inc: { stock: -item.quantity } },
          { session },
        );
        if (stockRes.matchedCount !== 1 || stockRes.modifiedCount !== 1) {
          throw new InsufficientStockError(item.key);
        }
      }

      await Cart.findOneAndUpdate(
        { sessionId: updated.sessionId },
        { $set: { items: [] } },
        { session },
      );

      claimed = updated;
    });
  } catch (error) {
    if (error instanceof InsufficientStockError) {
      // Transaction aborted: zero stock was deducted and cart was not cleared.
      // Record the captured payment as paid + refund_pending so it is never
      // mislabelled as unpaid/failed and cannot be re-fulfilled on retries.
      const now = new Date();
      const refundOrder = (await Order.findOneAndUpdate(
        { _id: order._id, status: { $in: ["pending_payment", "failed"] } },
        {
          $set: {
            status: "paid",
            fulfillmentStatus: "refund_pending",
            "payment.provider": "razorpay",
            "payment.razorpayPaymentId": payment.id,
            "payment.gatewayPaymentId": payment.id,
            "payment.lastStatusCode": "captured_insufficient_stock",
            "payment.lastStatusMessage":
              "Payment captured, but stock is unavailable — refund pending",
            "payment.paidAt": now,
            "payment.verifiedAt": now,
            "payment.stockDeducted": false,
            "payment.refundRequired": true,
          },
        },
        { new: true },
      )) as OrderDocument | null;

      if (!refundOrder) {
        const current = (await Order.findById(order._id)) as OrderDocument | null;
        if (current?.status === "paid") {
          return handleAlreadyPaidOrder(current, payment);
        }
        throw new RazorpayVerificationError(
          "Could not record refund-pending payment",
        );
      }

      console.error(
        "[razorpay/fulfill] payment captured with insufficient stock — marked refund_pending",
        { orderId: String(refundOrder._id), productId: error.productId },
      );

      return {
        order: refundOrder,
        alreadyPaid: false,
        markedPaid: true,
        refundRequired: true,
      };
    }

    if (isTransactionUnsupportedError(error)) {
      console.error(
        "[razorpay/fulfill] MongoDB transactions unsupported — refusing non-transactional fulfilment",
        error instanceof Error ? error.message : "unknown",
      );
      throw new Error(
        "MongoDB transactions are required for payment fulfilment",
      );
    }

    throw error;
  } finally {
    await session.endSession();
  }

  if (alreadyPaidOrder) {
    return handleAlreadyPaidOrder(alreadyPaidOrder, payment);
  }

  if (!claimed) {
    throw new RazorpayVerificationError(
      "Could not claim order for payment fulfillment",
    );
  }

  const fulfilledOrder = claimed as OrderDocument;

  // Post-commit email notification: outside the transaction and never for refund_pending.
  if (fulfilledOrder.fulfillmentStatus === "confirmed") {
    try {
      await notifyOrderPaid(fulfilledOrder);
    } catch (error) {
      console.error(
        "[razorpay/fulfill] post-payment notification failed",
        error instanceof Error ? error.message : "unknown",
      );
    }
  }

  const refreshed =
    ((await Order.findById(fulfilledOrder._id)) as OrderDocument | null) ||
    fulfilledOrder;
  return {
    order: refreshed,
    alreadyPaid: false,
    markedPaid: true,
    refundRequired: false,
  };
}

/**
 * Record a failed payment attempt. Never touches an order that is already paid
 * (including refund_pending) so delayed failure events cannot downgrade a
 * captured payment.
 */
export async function recordRazorpayFailure(
  order: OrderDocument,
  payment: RazorpayPaymentEntity,
): Promise<boolean> {
  if (!orderHasRazorpayOrderId(order, payment.order_id)) {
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
