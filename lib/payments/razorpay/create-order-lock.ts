import { randomBytes } from "crypto";
import { Order, type OrderDocument } from "@/lib/models/Order";
import { getRazorpayClient } from "./config";
import {
  buildUpdatedRazorpayHistory,
  isReusableRazorpayOrder,
} from "./order-matching";

export type CreateOrderLockConfig = {
  lockTtlMs: number;
  renewIntervalMs: number;
  apiTimeoutMs: number;
  pollDelayMs: number;
  maxPolls: number;
};

export const DEFAULT_CREATE_ORDER_LOCK_CONFIG: CreateOrderLockConfig = {
  lockTtlMs: 30_000,
  renewIntervalMs: 10_000,
  apiTimeoutMs: 25_000,
  pollDelayMs: 150,
  maxPolls: 10,
};

export type CreateOrderOutcome =
  | { kind: "ok"; razorpayOrderId: string; order: OrderDocument }
  | { kind: "already_paid"; order: OrderDocument }
  | { kind: "cancelled" }
  | { kind: "not_found" }
  | { kind: "in_progress" }
  | { kind: "uncertain"; reason: string }
  | { kind: "failed"; reason: string };

class RazorpayCreateTimeoutError extends Error {
  constructor() {
    super("Razorpay order creation timed out");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * razorpay@2.9.8 normalizes HTTP errors into `{ statusCode, error }`.
 * Only a 4xx HTTP rejection confirms Razorpay did NOT create an order.
 * Timeouts, network failures, and 5xx responses have an uncertain outcome.
 */
export function isDefiniteRazorpayRejection(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" && statusCode >= 400 && statusCode < 500;
}

export async function resetFailedOrderToPending(order: OrderDocument) {
  if (order.status === "failed") {
    await Order.updateOne(
      { _id: order._id, status: "failed" },
      { $set: { status: "pending_payment", fulfillmentStatus: "awaiting_payment" } },
    );
  }
}

export async function renewCreateLock(
  orderId: unknown,
  lockToken: string,
  lockTtlMs: number,
): Promise<boolean> {
  const res = await Order.updateOne(
    { _id: orderId, "payment.razorpayCreateLockToken": lockToken },
    {
      $set: {
        "payment.razorpayCreateLockExpiresAt": new Date(Date.now() + lockTtlMs),
      },
    },
  );
  return res.modifiedCount > 0;
}

export async function releaseCreateLock(orderId: unknown, lockToken: string) {
  await Order.updateOne(
    { _id: orderId, "payment.razorpayCreateLockToken": lockToken },
    {
      $set: {
        "payment.razorpayCreateLockToken": "",
        "payment.razorpayCreateLockExpiresAt": null,
      },
    },
  );
}

export async function commitCreatedRazorpayOrder(input: {
  order: OrderDocument;
  lockToken: string;
  razorpayOrderId: string;
  amount: number;
  currency: string;
}): Promise<boolean> {
  const updatedHistory = buildUpdatedRazorpayHistory(input.order, {
    razorpayOrderId: input.razorpayOrderId,
    amount: input.amount,
    currency: input.currency,
    createdAt: new Date(),
  });

  const res = await Order.updateOne(
    {
      _id: input.order._id,
      status: { $in: ["pending_payment", "failed"] },
      "payment.razorpayCreateLockToken": input.lockToken,
    },
    {
      $set: {
        status: "pending_payment",
        fulfillmentStatus: "awaiting_payment",
        "payment.provider": "razorpay",
        "payment.razorpayOrderId": input.razorpayOrderId,
        "payment.razorpayAmount": input.amount,
        "payment.razorpayPaymentId": "",
        "payment.razorpayOrderHistory": updatedHistory,
        "payment.lastStatusCode": "created",
        "payment.lastStatusMessage": "Awaiting customer payment",
        "payment.razorpayCreateLockToken": "",
        "payment.razorpayCreateLockExpiresAt": null,
      },
    },
  );
  return res.modifiedCount > 0;
}

function isLockFreeOrExpired(order: OrderDocument, now: Date): boolean {
  const token = order.payment?.razorpayCreateLockToken?.trim() || "";
  if (!token) return true;
  const expiresAt = order.payment?.razorpayCreateLockExpiresAt;
  if (!expiresAt) return true;
  return new Date(expiresAt).getTime() <= now.getTime();
}

/**
 * Idempotently obtain (reuse or create) a Razorpay order for a customer Order.
 *
 * Concurrency & timeout strategy:
 * - Acquires an atomic DB lock (`razorpayCreateLockToken` + expiry).
 * - Renews the lock periodically while the Razorpay API call is actively in
 *   flight, guarded by the exact `lockToken` so an active request cannot be
 *   overtaken, while a crashed process stops renewing and recovers after TTL.
 * - Wraps `rzp.orders.create` in a bounded timeout (`apiTimeoutMs`), because
 *   razorpay@2.9.8 does not expose axios timeout or AbortSignal options.
 * - On definite 4xx rejection from Razorpay, releases the lock immediately.
 * - On timeout or uncertain network/5xx error, stops renewing but DOES NOT
 *   release the lock immediately (keeps it for the bounded TTL cooldown) and
 *   attaches a token-guarded background commit in case the in-flight SDK call
 *   still resolves before the lock expires.
 */
export async function getOrCreateCustomerRazorpayOrder(input: {
  order: OrderDocument;
  amount: number;
  currency: string;
  lockConfig?: Partial<CreateOrderLockConfig>;
}): Promise<CreateOrderOutcome> {
  const cfg: CreateOrderLockConfig = {
    ...DEFAULT_CREATE_ORDER_LOCK_CONFIG,
    ...input.lockConfig,
  };
  const { order, amount, currency } = input;

  // Fast path: reuse an existing valid Razorpay order for the same amount/currency.
  if (isReusableRazorpayOrder(order, amount, currency)) {
    await resetFailedOrderToPending(order);
    return {
      kind: "ok",
      razorpayOrderId: order.payment.razorpayOrderId!,
      order,
    };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const now = new Date();
    const lockToken = randomBytes(16).toString("hex");
    const lockExpiresAt = new Date(now.getTime() + cfg.lockTtlMs);

    const claimed = (await Order.findOneAndUpdate(
      {
        _id: order._id,
        status: { $in: ["pending_payment", "failed"] },
        $or: [
          { "payment.razorpayCreateLockToken": { $exists: false } },
          { "payment.razorpayCreateLockToken": "" },
          { "payment.razorpayCreateLockExpiresAt": { $exists: false } },
          { "payment.razorpayCreateLockExpiresAt": null },
          { "payment.razorpayCreateLockExpiresAt": { $lte: now } },
        ],
      },
      {
        $set: {
          "payment.razorpayCreateLockToken": lockToken,
          "payment.razorpayCreateLockExpiresAt": lockExpiresAt,
        },
      },
      { new: true },
    )) as OrderDocument | null;

    if (!claimed) {
      let lockCleared = false;
      for (let poll = 0; poll < cfg.maxPolls; poll++) {
        await sleep(cfg.pollDelayMs);
        const latest = (await Order.findById(order._id)) as OrderDocument | null;
        if (!latest) return { kind: "not_found" };
        if (latest.status === "paid") return { kind: "already_paid", order: latest };
        if (latest.status === "cancelled") return { kind: "cancelled" };
        if (isReusableRazorpayOrder(latest, amount, currency)) {
          await resetFailedOrderToPending(latest);
          return {
            kind: "ok",
            razorpayOrderId: latest.payment.razorpayOrderId!,
            order: latest,
          };
        }
        if (isLockFreeOrExpired(latest, new Date())) {
          lockCleared = true;
          break;
        }
      }
      if (lockCleared) continue;
      return { kind: "in_progress" };
    }

    // Re-check after acquiring the lock in case a concurrent creator just finished.
    if (isReusableRazorpayOrder(claimed, amount, currency)) {
      await releaseCreateLock(order._id, lockToken);
      await resetFailedOrderToPending(claimed);
      return {
        kind: "ok",
        razorpayOrderId: claimed.payment.razorpayOrderId!,
        order: claimed,
      };
    }

    let renewTimer: ReturnType<typeof setInterval> | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let createPromise: Promise<{ id: string }> | undefined;
    let createdId = "";

    try {
      // Initialize client before starting the heartbeat; if this fails, no
      // external request was sent so releasing the lock is safe.
      let rzp;
      try {
        rzp = getRazorpayClient();
      } catch (initErr) {
        await releaseCreateLock(order._id, lockToken);
        const reason =
          initErr instanceof Error
            ? initErr.message
            : "Razorpay client initialization failed";
        return { kind: "failed", reason };
      }

      // Periodically renew the lock while this process is actively waiting on Razorpay.
      renewTimer = setInterval(() => {
        void renewCreateLock(order._id, lockToken, cfg.lockTtlMs).catch(() => {
          // Best-effort heartbeat; commit still checks lockToken.
        });
      }, cfg.renewIntervalMs);

      try {
        createPromise = Promise.resolve(
          rzp.orders.create({
            amount,
            currency,
            receipt: order.orderNumber.slice(0, 40),
            notes: { orderId: String(order._id), orderNumber: order.orderNumber },
          }),
        );
      } catch (syncCreateErr) {
        // Synchronous throw before any async request was dispatched: safe to unlock.
        await releaseCreateLock(order._id, lockToken);
        const reason =
          syncCreateErr instanceof Error
            ? syncCreateErr.message
            : "Razorpay order creation failed before dispatch";
        return { kind: "failed", reason };
      }

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new RazorpayCreateTimeoutError()),
          cfg.apiTimeoutMs,
        );
      });

      const created = await Promise.race([createPromise, timeoutPromise]);
      createdId = created.id;
    } catch (err) {
      if (err instanceof RazorpayCreateTimeoutError && createPromise) {
        // Do NOT release the lock immediately: the unabortable SDK call may
        // still succeed on Razorpay's side. If it resolves before the lock TTL
        // expires, persist it atomically (still guarded by lockToken).
        void createPromise
          .then((lateCreated) =>
            commitCreatedRazorpayOrder({
              order: claimed,
              lockToken,
              razorpayOrderId: lateCreated.id,
              amount,
              currency,
            }),
          )
          .catch(() => {
            // Leave lock to expire naturally after its bounded TTL cooldown.
          });
        return { kind: "uncertain", reason: err.message };
      }

      if (isDefiniteRazorpayRejection(err)) {
        // Razorpay definitively rejected the request (4xx): safe to unlock now.
        await releaseCreateLock(order._id, lockToken);
        const msg =
          typeof (err as { error?: { description?: unknown } }).error?.description === "string"
            ? String((err as { error?: { description?: string } }).error?.description)
            : "Razorpay rejected order creation";
        return { kind: "failed", reason: msg };
      }

      // Network / 5xx error: external Razorpay state is uncertain. Keep the lock
      // until its bounded TTL expires so an immediate retry does not create a
      // duplicate external Razorpay order while the first attempt may be settling.
      const reason = err instanceof Error ? err.message : "unknown";
      return { kind: "uncertain", reason };
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    const committed = await commitCreatedRazorpayOrder({
      order: claimed,
      lockToken,
      razorpayOrderId: createdId,
      amount,
      currency,
    });

    if (!committed) {
      const latest = (await Order.findById(order._id)) as OrderDocument | null;
      if (!latest) return { kind: "not_found" };
      if (latest.status === "paid") return { kind: "already_paid", order: latest };
      if (latest.status === "cancelled") return { kind: "cancelled" };
      if (isReusableRazorpayOrder(latest, amount, currency)) {
        return {
          kind: "ok",
          razorpayOrderId: latest.payment.razorpayOrderId!,
          order: latest,
        };
      }
      return { kind: "in_progress" };
    }

    return { kind: "ok", razorpayOrderId: createdId, order: claimed };
  }

  return { kind: "in_progress" };
}
