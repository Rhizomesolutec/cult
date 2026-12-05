import mongoose from "mongoose";
import {
  Order,
  type OrderDocument,
  type RazorpayOrderHistoryAttrs,
} from "@/lib/models/Order";

type OrderPaymentRef = {
  currency?: string;
  payment?: {
    provider?: string;
    razorpayOrderId?: string;
    razorpayAmount?: number;
    razorpayOrderHistory?: RazorpayOrderHistoryAttrs[];
  };
};

/**
 * True if `razorpayOrderId` is either the order's current Razorpay order ID or
 * present in its preserved Razorpay order history. Safe on legacy orders with
 * no history array.
 */
export function orderHasRazorpayOrderId(
  order: OrderPaymentRef,
  razorpayOrderId: string | null | undefined,
): boolean {
  const target = razorpayOrderId?.trim() || "";
  if (!target) return false;
  if (order.payment?.razorpayOrderId === target) return true;
  const history = order.payment?.razorpayOrderHistory;
  if (!Array.isArray(history)) return false;
  return history.some((entry) => entry.razorpayOrderId === target);
}

/**
 * True if the order already has a valid Razorpay order ID for the exact same
 * payable amount (in paise) and currency.
 */
export function isReusableRazorpayOrder(
  order: OrderPaymentRef,
  amountPaise: number,
  currency: string,
): boolean {
  const existingId = order.payment?.razorpayOrderId?.trim() || "";
  if (!existingId) return false;
  if (order.payment?.provider !== "razorpay") return false;
  if (order.payment?.razorpayAmount !== amountPaise) return false;
  const orderCurrency = (order.currency || "INR").toUpperCase();
  return orderCurrency === currency.toUpperCase();
}

/**
 * Append a new Razorpay order entry to the order's history without duplicates.
 * - Preserves the original `createdAt` of any existing history entries.
 * - Backfills a legacy `payment.razorpayOrderId` (that predates history)
 *   WITHOUT fabricating a `createdAt` timestamp.
 */
export function buildUpdatedRazorpayHistory(
  order: OrderPaymentRef,
  nextEntry: RazorpayOrderHistoryAttrs,
): RazorpayOrderHistoryAttrs[] {
  const existing = Array.isArray(order.payment?.razorpayOrderHistory)
    ? [...order.payment.razorpayOrderHistory]
    : [];
  const seen = new Set(existing.map((entry) => entry.razorpayOrderId));

  const previousId = order.payment?.razorpayOrderId?.trim() || "";
  if (previousId && !seen.has(previousId)) {
    existing.push({
      razorpayOrderId: previousId,
      amount: order.payment?.razorpayAmount || 0,
      currency: (order.currency || "INR").toUpperCase(),
    });
    seen.add(previousId);
  }

  if (!seen.has(nextEntry.razorpayOrderId)) {
    existing.push(nextEntry);
  }
  return existing;
}

/**
 * Return all unique Razorpay order IDs associated with an order:
 * current `payment.razorpayOrderId` first, followed by historical IDs (newest first).
 */
export function getAssociatedRazorpayOrderIds(order: OrderPaymentRef): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const current = order.payment?.razorpayOrderId?.trim() || "";
  if (current) {
    ids.push(current);
    seen.add(current);
  }
  const history = Array.isArray(order.payment?.razorpayOrderHistory)
    ? [...order.payment.razorpayOrderHistory].reverse()
    : [];
  for (const entry of history) {
    const id = entry.razorpayOrderId?.trim() || "";
    if (id && !seen.has(id)) {
      ids.push(id);
      seen.add(id);
    }
  }
  return ids;
}

export type WebhookOrderMatchResult =
  | {
      order: OrderDocument;
      ambiguous: false;
      matchSource: "current" | "notes_fallback" | "history";
      matchedCount: 1;
    }
  | {
      order: null;
      ambiguous: true;
      matchSource: "ambiguous";
      matchedCount: number;
    }
  | {
      order: null;
      ambiguous: false;
      matchSource: "none";
      matchedCount: 0;
    };

/**
 * Look up a customer Order for an incoming Razorpay webhook, failing closed if
 * more than one distinct Order document is associated with `razorpayOrderId`:
 * 1. Query both current `payment.razorpayOrderId` and historical
 *    `payment.razorpayOrderHistory.razorpayOrderId` (up to 2 docs each).
 * 2. Include `payment.notes.orderId` if it is a valid ObjectId AND strictly
 *    confirmed to contain `razorpayOrderId` in its current ID or history.
 * 3. Deduplicate all matched Orders by `_id`.
 * 4. If more than one distinct Order matches, return `ambiguous: true` so the
 *    webhook refuses to fulfil rather than silently picking the first document.
 */
export async function findCustomerOrderForWebhook(input: {
  razorpayOrderId: string;
  notesOrderId?: string;
}): Promise<WebhookOrderMatchResult> {
  const razorpayOrderId = input.razorpayOrderId.trim();
  if (!razorpayOrderId) {
    return { order: null, ambiguous: false, matchSource: "none", matchedCount: 0 };
  }

  const [byCurrent, byHistory] = (await Promise.all([
    Order.find({ "payment.razorpayOrderId": razorpayOrderId }, null, { limit: 2 }),
    Order.find(
      { "payment.razorpayOrderHistory.razorpayOrderId": razorpayOrderId },
      null,
      { limit: 2 },
    ),
  ])) as [OrderDocument[], OrderDocument[]];

  const matchesById = new Map<string, OrderDocument>();
  for (const doc of byCurrent) {
    matchesById.set(String(doc._id), doc);
  }
  for (const doc of byHistory) {
    matchesById.set(String(doc._id), doc);
  }

  let notesMatched = false;
  const notesOrderId = input.notesOrderId?.trim() || "";
  if (notesOrderId && mongoose.Types.ObjectId.isValid(notesOrderId)) {
    const candidate = (await Order.findById(notesOrderId)) as OrderDocument | null;
    if (candidate && orderHasRazorpayOrderId(candidate, razorpayOrderId)) {
      matchesById.set(String(candidate._id), candidate);
      notesMatched = true;
    } else if (candidate) {
      console.warn(
        "[razorpay/webhook] notes.orderId fallback rejected: Razorpay order ID not associated with order",
        { orderId: notesOrderId },
      );
    }
  }

  if (matchesById.size > 1) {
    return {
      order: null,
      ambiguous: true,
      matchSource: "ambiguous",
      matchedCount: matchesById.size,
    };
  }

  if (matchesById.size === 0) {
    return { order: null, ambiguous: false, matchSource: "none", matchedCount: 0 };
  }

  const [onlyOrder] = matchesById.values();
  const matchSource: "current" | "notes_fallback" | "history" =
    byCurrent.length > 0
      ? "current"
      : notesMatched
        ? "notes_fallback"
        : "history";

  return {
    order: onlyOrder,
    ambiguous: false,
    matchSource,
    matchedCount: 1,
  };
}
