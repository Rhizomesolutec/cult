"use client";

import { useCallback, useEffect, useState } from "react";
import { AdminShell } from "../AdminShell";
import { formatINR } from "@/lib/commerce-client";
import { isRetainedLivePurchaseOrder } from "./purchase-filter";
import styles from "../admin.module.css";

type OrderView = {
  id: string;
  orderNumber: string;
  status: string;
  fulfillmentStatus: string;
  subtotal: number;
  deliveryCharge: number;
  total: number;
  currency: string;
  customer: {
    name: string;
    email: string;
    phone?: string;
    address?: string;
    city?: string;
    pincode?: string;
  };
  items: {
    name: string;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
  }[];
  payment?: {
    provider?: string;
    demoRef?: string;
    gatewayPaymentId?: string;
    razorpayPaymentId?: string;
    paidAt?: string;
    refundRequired?: boolean;
  };
  delivery?: {
    agencyName?: string;
    agencyEmail?: string;
    trackingNumber?: string;
    notes?: string;
    dispatchedAt?: string;
    deliveredAt?: string;
  };
  emailLog?: {
    type: string;
    to: string;
    subject: string;
    status: string;
    error?: string;
    sentAt?: string;
  }[];
  createdAt?: string;
};

type DuplicatePaymentView = {
  id: string;
  orderId: string;
  razorpayOrderId: string;
  originalProvider: string;
  originalPaymentId: string;
  duplicatePaymentId: string;
  amount: number;
  currency: string;
  detectedAt: string;
  status: "pending_review" | "refunded" | "resolved";
  notes: string;
};

type DuplicateFilter = "all" | "pending_review" | "refunded" | "resolved";

const DUP_FILTERS: { value: DuplicateFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "pending_review", label: "Pending review" },
  { value: "refunded", label: "Refunded" },
  { value: "resolved", label: "Resolved" },
];

export default function AdminOrdersPage() {
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<
    Record<
      string,
      { agencyName: string; agencyEmail: string; trackingNumber: string; notes: string }
    >
  >({});

  // Duplicate captured payments state
  const [duplicates, setDuplicates] = useState<DuplicatePaymentView[]>([]);
  const [dupFilter, setDupFilter] = useState<DuplicateFilter>("all");
  const [dupPage, setDupPage] = useState(1);
  const [dupTotalPages, setDupTotalPages] = useState(1);
  const [dupPendingCount, setDupPendingCount] = useState(0);
  const [dupLoading, setDupLoading] = useState(true);
  const [dupBusyId, setDupBusyId] = useState<string | null>(null);
  const [dupNotes, setDupNotes] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/orders", { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to load orders");
    const list = (data.orders ?? []) as OrderView[];
    setOrders(list);
    const next: typeof drafts = {};
    for (const o of list) {
      next[o.id] = {
        agencyName: o.delivery?.agencyName || "",
        agencyEmail: o.delivery?.agencyEmail || "",
        trackingNumber: o.delivery?.trackingNumber || "",
        notes: o.delivery?.notes || "",
      };
    }
    setDrafts(next);
  }, []);

  const loadDuplicates = useCallback(
    async (filter: DuplicateFilter, page: number) => {
      const qs = new URLSearchParams({
        page: String(page),
        limit: "10",
      });
      if (filter !== "all") qs.set("status", filter);
      const res = await fetch(`/api/admin/duplicate-payments?${qs.toString()}`, {
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to load duplicate payments");
      }
      const list = (data.records ?? []) as DuplicatePaymentView[];
      setDuplicates(list);
      setDupTotalPages(data.pagination?.totalPages ?? 1);
      setDupPendingCount(data.pendingCount ?? 0);
      setDupNotes((prev) => {
        const next = { ...prev };
        for (const rec of list) {
          next[rec.id] = rec.notes || "";
        }
        return next;
      });
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await load();
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : "Failed to load orders");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadDuplicates(dupFilter, dupPage);
      } catch (e) {
        if (!cancelled) {
          setError(
            e instanceof Error ? e.message : "Failed to load duplicate payments",
          );
        }
      } finally {
        if (!cancelled) setDupLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadDuplicates, dupFilter, dupPage]);

  const updateOrder = async (
    id: string,
    body: Record<string, string | undefined>,
  ) => {
    setBusyId(id);
    setError("");
    setSuccess("");
    try {
      const res = await fetch(`/api/admin/orders/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Update failed");
      setSuccess(`Updated ${data.order.orderNumber}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusyId(null);
    }
  };

  const updateDuplicate = async (
    id: string,
    body: { status?: "pending_review" | "resolved"; notes?: string },
  ) => {
    setDupBusyId(id);
    setError("");
    setSuccess("");
    try {
      const res = await fetch(`/api/admin/duplicate-payments/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update review");
      setSuccess("Updated duplicate payment review");
      await loadDuplicates(dupFilter, dupPage);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to update review");
    } finally {
      setDupBusyId(null);
    }
  };

  const visibleOrders = orders.filter(isRetainedLivePurchaseOrder);

  const refundPendingOrdersCount = visibleOrders.filter(
    (o) =>
      o.fulfillmentStatus === "refund_pending" || o.payment?.refundRequired,
  ).length;

  return (
    <AdminShell>
      <h1 className={styles.pageTitle}>Purchases</h1>
      <p className={styles.pageLead}>
        Live MongoDB order records — customer delivery details, payment,
        fulfillment, and email log. Mark shipped / delivered to trigger SMTP
        mails when configured.
      </p>

      {refundPendingOrdersCount > 0 ? (
        <div className={styles.alertBanner} role="status">
          <strong>
            {refundPendingOrdersCount} refund-pending order
            {refundPendingOrdersCount === 1 ? "" : "s"} require attention.
          </strong>{" "}
          These orders have captured payments where stock was unavailable and
          cannot be shipped. Process refunds through the Razorpay Dashboard.
        </div>
      ) : null}

      {error ? <p className={styles.error}>{error}</p> : null}
      {success ? <p className={styles.success}>{success}</p> : null}

      <section className={styles.panel} aria-label="Duplicate captured payments">
        <div className={styles.orderHead}>
          <div>
            <h2>Duplicate Captured Payments</h2>
            <p className={styles.muted} style={{ margin: "0.25rem 0 0" }}>
              Second distinct captured Razorpay payments detected on already-paid
              orders. Refunds must be completed in the Razorpay Dashboard; this
              panel tracks admin review status and notes only.
            </p>
          </div>
          {dupPendingCount > 0 ? (
            <span className={`${styles.badge} ${styles.badgeWarn}`}>
              {dupPendingCount} pending review
            </span>
          ) : (
            <span className={styles.badge}>0 pending review</span>
          )}
        </div>

        <div className={styles.filterBar}>
          {DUP_FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              className={`${styles.btn} ${styles.btnGhost} ${
                dupFilter === f.value ? styles.filterBtnActive : ""
              }`}
              onClick={() => {
                setDupFilter(f.value);
                setDupPage(1);
              }}
            >
              {f.label}
            </button>
          ))}
        </div>

        {dupLoading ? (
          <p className={styles.muted}>Loading duplicate payments…</p>
        ) : duplicates.length === 0 ? (
          <p className={styles.muted}>
            No duplicate captured payment records for this filter.
          </p>
        ) : (
          duplicates.map((rec) => {
            const isPending = rec.status === "pending_review";
            const noteDraft = dupNotes[rec.id] ?? rec.notes ?? "";
            return (
              <div
                key={rec.id}
                className={`${styles.dupBlock} ${
                  isPending ? styles.dupBlockPending : ""
                }`}
              >
                <div className={styles.orderHead}>
                  <strong>Duplicate Payment · {rec.duplicatePaymentId}</strong>
                  <span
                    className={`${styles.badge} ${
                      isPending ? styles.badgeWarn : styles.badgePaid
                    }`}
                  >
                    {rec.status.replace(/_/g, " ")}
                  </span>
                </div>
                <div className={styles.orderMeta} style={{ marginBottom: "0.75rem" }}>
                  <div>
                    Order ID: <strong>{rec.orderId}</strong>
                  </div>
                  <div>
                    Original payment:{" "}
                    <strong>
                      {rec.originalPaymentId || "—"}
                      {rec.originalProvider ? ` (${rec.originalProvider})` : ""}
                    </strong>
                  </div>
                  <div>
                    Duplicate payment: <strong>{rec.duplicatePaymentId}</strong>
                  </div>
                  <div>
                    Amount:{" "}
                    <strong>
                      {rec.currency === "INR"
                        ? formatINR(rec.amount / 100)
                        : `${(rec.amount / 100).toFixed(2)} ${rec.currency}`}
                    </strong>
                  </div>
                  <div>
                    Detected:{" "}
                    <strong>
                      {rec.detectedAt
                        ? new Date(rec.detectedAt).toLocaleString("en-IN")
                        : "—"}
                    </strong>
                  </div>
                </div>
                <div className={styles.form}>
                  <div>
                    <label className={styles.label}>Admin review notes</label>
                    <input
                      className={styles.input}
                      value={noteDraft}
                      placeholder="Record Razorpay Dashboard refund reference or resolution details"
                      disabled={dupBusyId === rec.id}
                      onChange={(e) =>
                        setDupNotes((prev) => ({
                          ...prev,
                          [rec.id]: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnGhost}`}
                      disabled={dupBusyId === rec.id}
                      onClick={() =>
                        void updateDuplicate(rec.id, { notes: noteDraft })
                      }
                    >
                      Save notes
                    </button>
                    {rec.status !== "resolved" ? (
                      <button
                        type="button"
                        className={styles.btn}
                        disabled={dupBusyId === rec.id}
                        onClick={() =>
                          void updateDuplicate(rec.id, {
                            status: "resolved",
                            notes: noteDraft,
                          })
                        }
                      >
                        Mark review resolved
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnGhost}`}
                        disabled={dupBusyId === rec.id}
                        onClick={() =>
                          void updateDuplicate(rec.id, {
                            status: "pending_review",
                            notes: noteDraft,
                          })
                        }
                      >
                        Reopen review
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}

        {dupTotalPages > 1 ? (
          <div className={styles.actions} style={{ marginTop: "0.75rem" }}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnGhost}`}
              disabled={dupPage <= 1}
              onClick={() => setDupPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </button>
            <span className={styles.muted} style={{ alignSelf: "center" }}>
              Page {dupPage} of {dupTotalPages}
            </span>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnGhost}`}
              disabled={dupPage >= dupTotalPages}
              onClick={() => setDupPage((p) => Math.min(dupTotalPages, p + 1))}
            >
              Next
            </button>
          </div>
        ) : null}
      </section>

      {loading ? <p className={styles.muted}>Loading purchases…</p> : null}

      {!loading && visibleOrders.length === 0 ? (
        <p className={styles.muted}>No purchases in the database yet.</p>
      ) : null}

      {visibleOrders.map((order) => {
        const draft = drafts[order.id] || {
          agencyName: "",
          agencyEmail: "",
          trackingNumber: "",
          notes: "",
        };
        const isRefundPending =
          order.fulfillmentStatus === "refund_pending" ||
          order.payment?.refundRequired === true;
        const canShipOrDeliver =
          order.status === "paid" &&
          !isRefundPending &&
          ["confirmed", "packed", "shipped", "delivered"].includes(
            order.fulfillmentStatus,
          );

        return (
          <article
            key={order.id}
            className={`${styles.orderBlock} ${
              isRefundPending ? styles.orderRefundPending : ""
            }`}
          >
            <div className={styles.orderHead}>
              <div>
                <strong>{order.orderNumber}</strong>
                <div className={styles.muted}>
                  {order.createdAt
                    ? new Date(order.createdAt).toLocaleString("en-IN")
                    : "—"}
                </div>
              </div>
              <div className={styles.actions}>
                <span
                  className={`${styles.badge} ${
                    order.status === "paid" ? styles.badgePaid : styles.badgePending
                  }`}
                >
                  pay: {order.status.replace(/_/g, " ")}
                </span>
                <span
                  className={`${styles.badge} ${
                    isRefundPending ? styles.badgeWarn : ""
                  }`}
                >
                  ship: {order.fulfillmentStatus.replace(/_/g, " ")}
                </span>
              </div>
            </div>

            {isRefundPending ? (
              <div className={styles.alertBanner} role="alert">
                <strong>REFUND PENDING:</strong> Payment was captured, but stock
                was unavailable. Shipping and delivery are blocked — issue the
                refund through the Razorpay Dashboard.
              </div>
            ) : null}

            <div className={styles.orderMeta}>
              <div>
                Customer: <strong>{order.customer.name}</strong>
              </div>
              <div>
                Email: <strong>{order.customer.email}</strong>
              </div>
              {order.customer.phone ? (
                <div>
                  Phone: <strong>{order.customer.phone}</strong>
                </div>
              ) : null}
              <div>
                Address:{" "}
                <strong>
                  {[
                    order.customer.address,
                    order.customer.city,
                    order.customer.pincode,
                  ]
                    .filter(Boolean)
                    .join(", ") || "—"}
                </strong>
              </div>
              <div>
                Payment provider:{" "}
                <strong>{order.payment?.provider || "—"}</strong>
                {order.payment?.demoRef ||
                order.payment?.gatewayPaymentId ||
                order.payment?.razorpayPaymentId
                  ? ` · ref ${
                      order.payment.demoRef ||
                      order.payment.gatewayPaymentId ||
                      order.payment.razorpayPaymentId
                    }`
                  : ""}
              </div>
              {order.payment?.paidAt ? (
                <div>
                  Paid at:{" "}
                  <strong>
                    {new Date(order.payment.paidAt).toLocaleString("en-IN")}
                  </strong>
                </div>
              ) : null}
            </div>

            <ul className={styles.itemList}>
              {order.items.map((item, idx) => (
                <li key={`${order.id}-${idx}`}>
                  <span>
                    {item.name} × {item.quantity}
                  </span>
                  <span>{formatINR(item.lineTotal)}</span>
                </li>
              ))}
            </ul>
            <p style={{ margin: "0.75rem 0 1rem", fontWeight: 600 }}>
              Books · {formatINR(order.subtotal)}
              <br />
              Delivery · {formatINR(order.deliveryCharge)}
              <br />
              Total · {formatINR(order.total)}
            </p>

            <div className={styles.form} style={{ marginBottom: "1rem" }}>
              <div className={styles.formRow}>
                <div>
                  <label className={styles.label}>Agency name</label>
                  <input
                    className={styles.input}
                    value={draft.agencyName}
                    onChange={(e) =>
                      setDrafts((d) => ({
                        ...d,
                        [order.id]: { ...draft, agencyName: e.target.value },
                      }))
                    }
                  />
                </div>
                <div>
                  <label className={styles.label}>Agency email</label>
                  <input
                    className={styles.input}
                    value={draft.agencyEmail}
                    onChange={(e) =>
                      setDrafts((d) => ({
                        ...d,
                        [order.id]: { ...draft, agencyEmail: e.target.value },
                      }))
                    }
                  />
                </div>
              </div>
              <div className={styles.formRow}>
                <div>
                  <label className={styles.label}>Tracking number</label>
                  <input
                    className={styles.input}
                    value={draft.trackingNumber}
                    onChange={(e) =>
                      setDrafts((d) => ({
                        ...d,
                        [order.id]: {
                          ...draft,
                          trackingNumber: e.target.value,
                        },
                      }))
                    }
                  />
                </div>
                <div>
                  <label className={styles.label}>Delivery notes</label>
                  <input
                    className={styles.input}
                    value={draft.notes}
                    onChange={(e) =>
                      setDrafts((d) => ({
                        ...d,
                        [order.id]: { ...draft, notes: e.target.value },
                      }))
                    }
                  />
                </div>
              </div>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnGhost}`}
                  disabled={busyId === order.id}
                  onClick={() =>
                    void updateOrder(order.id, {
                      ...draft,
                    })
                  }
                >
                  Save delivery fields
                </button>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={busyId === order.id || !canShipOrDeliver}
                  onClick={() =>
                    void updateOrder(order.id, {
                      ...draft,
                      fulfillmentStatus: "shipped",
                    })
                  }
                >
                  Mark shipped + email
                </button>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={busyId === order.id || !canShipOrDeliver}
                  onClick={() =>
                    void updateOrder(order.id, {
                      ...draft,
                      fulfillmentStatus: "delivered",
                    })
                  }
                >
                  Mark delivered + email
                </button>
              </div>
            </div>

            <div>
              <strong style={{ fontSize: "0.75rem", letterSpacing: "0.12em" }}>
                EMAIL LOG (DB)
              </strong>
              {(order.emailLog?.length ?? 0) === 0 ? (
                <p className={styles.muted}>No emails logged yet.</p>
              ) : (
                <ul className={styles.itemList}>
                  {order.emailLog?.map((log, idx) => (
                    <li key={`${order.id}-mail-${idx}`}>
                      <span>
                        {log.type} → {log.to || "(none)"} · {log.status}
                        {log.error ? ` (${log.error})` : ""}
                      </span>
                      <span>
                        {log.sentAt
                          ? new Date(log.sentAt).toLocaleString("en-IN")
                          : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </article>
        );
      })}
    </AdminShell>
  );
}
