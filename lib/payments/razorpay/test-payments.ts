import {
  RazorpayTestPayment,
  type RazorpayTestPaymentDocument,
} from "@/lib/models/RazorpayTestPayment";
import {
  assertTestPaymentMatches,
  nextTestStatus,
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
 * webhook event ids are skipped, "paid" can never be downgraded, and amount,
 * currency and order id must match the stored record.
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
  const set: Record<string, unknown> = {};
  if (incoming) {
    set.status = nextTestStatus(record.status, incoming);
    // Never replace the payment id of an already captured payment.
    if (record.status !== "paid") set.razorpayPaymentId = input.payment.id;
    if (incoming === "failed" && record.status !== "paid") {
      set.lastError = input.payment.error_description?.slice(0, 200) || "Payment failed";
    }
  }
  if (input.source === "browser" && incoming === "paid") {
    set.browserVerifiedAt = now;
  }
  const update: Record<string, unknown> = { $set: set };
  if (input.source === "webhook") {
    set["webhook.verified"] = true;
    set["webhook.lastEvent"] = input.event || "";
    set["webhook.receivedAt"] = now;
    update.$inc = { "webhook.count": 1 };
  }
  if (input.eventId) update.$addToSet = { processedEventIds: input.eventId };

  const res = await RazorpayTestPayment.updateOne(
    {
      _id: record._id,
      ...(input.eventId ? { processedEventIds: { $ne: input.eventId } } : {}),
    },
    update,
  );
  const fresh = (await RazorpayTestPayment.findById(record._id)) || record;
  if (res.modifiedCount === 0 && input.eventId) {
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
