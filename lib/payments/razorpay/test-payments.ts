import {
  RazorpayTestPayment,
  type RazorpayTestPaymentDocument,
} from "@/lib/models/RazorpayTestPayment";
import {
  assertTestPaymentMatches,
  statusFromPayment,
} from "./test-mode";

/*
 * Admin TEST payment persistence. This module must never import the Order or
 * Product models or the email layer — test transactions are fully isolated from
 * real customer orders, stock and notifications.
 */

export type TestPaymentEntity = {
  id: string;
  order_id?: string | null;
  amount: number;
  currency: string;
  status: string;
  error_description?: string | null;
};

export type ApplyTestResult =
  | { found: false }
  | { found: true; duplicate: true; record: RazorpayTestPaymentDocument }
  | { found: true; duplicate: false; record: RazorpayTestPaymentDocument };

/**
 * Apply a Razorpay payment result to a TEST record. Idempotent: replayed
 * webhook event ids are skipped, "paid" is terminal (enforced atomically in the
 * database write, not from the earlier read), and amount, currency and order id
 * must match the stored record.
 */
export async function applyTestPaymentResult(input: {
  razorpayOrderId: string;
  payment: TestPaymentEntity;
  source: "browser" | "webhook";
  event?: string;
  eventId?: string;
}): Promise<ApplyTestResult> {
  const record = await RazorpayTestPayment.findOne({
    razorpayOrderId: input.razorpayOrderId,
  });
  if (!record) return { found: false };

  if (input.eventId && record.processedEventIds.includes(input.eventId)) {
    return { found: true, duplicate: true, record };
  }

  assertTestPaymentMatches(record, input.payment);

  const incoming = statusFromPayment(input.payment.status);
  const now = new Date();
  const dedupe = input.eventId
    ? { processedEventIds: { $ne: input.eventId } }
    : {};

  // Bookkeeping that is always safe to apply (never touches status/payment id).
  const trackingSet: Record<string, unknown> = {};
  if (input.source === "browser" && incoming === "paid") {
    trackingSet.browserVerifiedAt = now;
  }
  const trackingUpdate: Record<string, unknown> = { $set: trackingSet };
  if (input.source === "webhook") {
    trackingSet["webhook.verified"] = true;
    trackingSet["webhook.lastEvent"] = input.event || "";
    trackingSet["webhook.receivedAt"] = now;
    trackingUpdate.$inc = { "webhook.count": 1 };
  }
  if (input.eventId) {
    trackingUpdate.$addToSet = { processedEventIds: input.eventId };
  }

  let modified = 0;

  // 1) Status transition as ONE atomic conditional update. The `status != paid`
  //    guard is evaluated by MongoDB at write time, not from the earlier read,
  //    so a stale read can never let a late event overwrite "paid".
  if (incoming) {
    const statusSet: Record<string, unknown> = {
      ...trackingSet,
      status: incoming,
      razorpayPaymentId: input.payment.id,
    };
    if (incoming === "failed") {
      statusSet.lastError =
        input.payment.error_description?.slice(0, 200) || "Payment failed";
    }
    const res = await RazorpayTestPayment.updateOne(
      { _id: record._id, status: { $ne: "paid" }, ...dedupe },
      { ...trackingUpdate, $set: statusSet },
    );
    modified = res.modifiedCount;
  }

  // 2) Record is already paid (or the event carries no status): apply the
  //    bookkeeping only. Still guarded by the event-id check for idempotency.
  if (modified === 0 && (input.eventId || Object.keys(trackingSet).length > 0)) {
    const res = await RazorpayTestPayment.updateOne(
      { _id: record._id, ...dedupe },
      trackingUpdate,
    );
    modified = res.modifiedCount;
  }

  const fresh = (await RazorpayTestPayment.findById(record._id)) || record;
  if (modified === 0 && input.eventId) {
    // Event id was already claimed by a concurrent delivery.
    return { found: true, duplicate: true, record: fresh };
  }
  return { found: true, duplicate: false, record: fresh };
}
/** Admin-safe view of a TEST record (no secrets, no raw event ids). */
export function toAdminView(r: RazorpayTestPaymentDocument) {
  return {
    label: "TEST" as const,
    razorpayOrderId: r.razorpayOrderId,
    razorpayPaymentId: r.razorpayPaymentId || null,
    amount: r.amount,
    currency: r.currency,
    status: r.status,
    browserVerifiedAt: r.browserVerifiedAt ?? null,
    webhook: {
      verified: r.webhook?.verified ?? false,
      lastEvent: r.webhook?.lastEvent || null,
      receivedAt: r.webhook?.receivedAt ?? null,
      count: r.webhook?.count ?? 0,
    },
    lastError: r.lastError || null,
    createdAt: (r as { createdAt?: Date }).createdAt ?? null,
  };
}
