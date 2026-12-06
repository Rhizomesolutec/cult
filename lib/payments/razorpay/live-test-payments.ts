import {
  RazorpayLiveTestPayment,
  type RazorpayLiveTestPaymentDocument,
} from "@/lib/models/RazorpayLiveTestPayment";
import {
  assertLiveTestPaymentMatches,
  statusFromLivePayment,
} from "./live-test-mode";

/*
 * Admin LIVE test payment persistence.
 * This module must NEVER import Order, Product, Cart, or email notification
 * modules — LIVE admin test transactions are strictly isolated from customer
 * orders, inventory, carts, and customer emails.
 */

export type LiveTestPaymentEntity = {
  id: string;
  order_id?: string | null;
  amount: number;
  currency: string;
  status: string;
  error_description?: string | null;
};

export type ApplyLiveTestResult =
  | { found: false }
  | { found: true; duplicate: true; record: RazorpayLiveTestPaymentDocument }
  | { found: true; duplicate: false; record: RazorpayLiveTestPaymentDocument };

/**
 * Apply a verified Razorpay payment result to an isolated LIVE_TEST record.
 * - Matches by trusted server-side `razorpayOrderId` in `razorpay_live_test_payments`.
 * - Verifies order ID, currency, and exact amount (100 paise) before mutating.
 * - Enforces atomic idempotency via `processedEventIds` and terminal `paid` guard.
 */
export async function applyLiveTestPaymentResult(input: {
  razorpayOrderId: string;
  payment: LiveTestPaymentEntity;
  source: "browser" | "webhook";
  event?: string;
  eventId?: string;
}): Promise<ApplyLiveTestResult> {
  const record = await RazorpayLiveTestPayment.findOne({
    razorpayOrderId: input.razorpayOrderId,
  });
  if (!record) return { found: false };

  if (input.eventId && record.processedEventIds.includes(input.eventId)) {
    return { found: true, duplicate: true, record };
  }

  assertLiveTestPaymentMatches(record, input.payment);

  // Determine the permitted status transition strictly from source + event + payment status:
  // - `payment.failed` sets `failed` ONLY when `payment.status === "failed"`;
  //   inconsistent statuses leave payment status unchanged while preserving safe bookkeeping.
  // - `payment.captured` and `order.paid` may only mark `paid` when a real payment
  //   entity with a non-empty `id` has `status === "captured"`.
  let incoming = statusFromLivePayment(input.payment.status);
  if (input.source === "webhook") {
    if (input.event === "payment.failed") {
      incoming = input.payment.status === "failed" ? "failed" : null;
    } else if (
      input.event === "payment.captured" ||
      input.event === "order.paid"
    ) {
      incoming =
        Boolean(input.payment.id?.trim()) && input.payment.status === "captured"
          ? "paid"
          : null;
    }
  }
  const now = new Date();
  const dedupe = input.eventId
    ? { processedEventIds: { $ne: input.eventId } }
    : {};

  // Safe bookkeeping fields (never downgrade status or overwrite payment id).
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

  // 1) Atomic conditional status transition (`status != paid` enforced in MongoDB).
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
    const res = await RazorpayLiveTestPayment.updateOne(
      { _id: record._id, status: { $ne: "paid" }, ...dedupe },
      { ...trackingUpdate, $set: statusSet },
    );
    modified = res.modifiedCount;
  }

  // 2) Record already paid (or event carries no status): apply bookkeeping only.
  if (modified === 0 && (input.eventId || Object.keys(trackingSet).length > 0)) {
    const res = await RazorpayLiveTestPayment.updateOne(
      { _id: record._id, ...dedupe },
      trackingUpdate,
    );
    modified = res.modifiedCount;
  }

  const fresh = (await RazorpayLiveTestPayment.findById(record._id)) || record;
  if (modified === 0 && input.eventId) {
    return { found: true, duplicate: true, record: fresh };
  }
  return { found: true, duplicate: false, record: fresh };
}

/** Admin-safe view of a LIVE_TEST record (never returns secrets or raw event ids). */
export function toAdminLiveTestView(r: RazorpayLiveTestPaymentDocument) {
  return {
    label: "LIVE_TEST" as const,
    razorpayOrderId: r.razorpayOrderId,
    razorpayPaymentId: r.razorpayPaymentId || null,
    amount: r.amount,
    currency: r.currency,
    status: r.status,
    createdBy: r.createdBy || null,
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
