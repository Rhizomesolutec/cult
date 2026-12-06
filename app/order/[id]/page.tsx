"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { SiteHeader } from "@/app/components/SiteHeader";
import { formatINR } from "@/lib/commerce-client";
import styles from "./page.module.css";

type OrderView = {
  id: string;
  orderNumber: string;
  status: string;
  fulfillmentStatus?: string;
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
    merchTxnId?: string;
    atomTxnId?: string;
    gatewayPaymentId?: string;
  };
  delivery?: {
    trackingNumber?: string;
  };
};

function titleForStatus(status: string | undefined) {
  if (status === "paid") return "Payment successful";
  if (status === "failed" || status === "cancelled") return "Payment failed";
  if (status === "pending_payment") return "Payment pending";
  return "Order details";
}

function formatStatusLabel(value: string | undefined, fallback: string) {
  const raw = (value || fallback).replace(/_/g, " ").trim();
  if (!raw) return fallback;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function readAccessToken() {
  try {
    return (
      new URLSearchParams(window.location.search).get("access")?.trim() || ""
    );
  } catch {
    return "";
  }
}

export default function OrderPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [order, setOrder] = useState<OrderView | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");

  useEffect(() => {
    if (!params?.id) return;
    let cancelled = false;
    (async () => {
      try {
        const access = readAccessToken();
        const qs = access ? `?access=${encodeURIComponent(access)}` : "";
        const res = await fetch(`/api/orders/${params.id}${qs}`, {
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok) {
          if (res.status === 403) {
            throw new Error(
              "Unable to load this order. Please open the link from your order confirmation or contact support with your order number.",
            );
          }
          throw new Error(data.error || "Failed to load order");
        }
        if (!cancelled) setOrder(data.order);
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : "Failed to load order");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [params?.id]);

  const checkPaymentStatus = async () => {
    if (!params?.id) return;
    setChecking(true);
    setStatusMsg("");
    setError("");
    try {
      const access = readAccessToken();
      const statusEndpoint =
        order?.payment?.provider === "razorpay"
          ? "/api/payments/razorpay/status"
          : "/api/payments/nttdata/status";
      const res = await fetch(statusEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: params.id, access }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Status check failed");

      const qs = access ? `?access=${encodeURIComponent(access)}` : "";
      const orderRes = await fetch(`/api/orders/${params.id}${qs}`, {
        cache: "no-store",
      });
      const orderData = await orderRes.json();
      if (orderRes.ok) setOrder(orderData.order);

      if (data.order?.status === "paid") {
        setStatusMsg("Payment confirmed.");
      } else if (data.order?.status === "failed") {
        setStatusMsg("Payment was not successful.");
      } else {
        setStatusMsg(
          "Payment is still pending. Try again shortly.",
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Status check failed");
    } finally {
      setChecking(false);
    }
  };

  const retryPayment = () => {
    router.push("/checkout");
  };

  return (
    <>
      <SiteHeader />
      <main className={styles.page}>
        <span className={styles.eyebrow}>Confirmation</span>
        <h1 className={styles.title}>{titleForStatus(order?.status)}</h1>

        {order?.status === "pending_payment" ? (
          <p className={styles.status}>
            Your order is reserved while we wait for payment confirmation. You
            can refresh the status below if you already paid.
          </p>
        ) : null}
        {order?.status === "failed" || order?.status === "cancelled" ? (
          <p className={styles.status}>
            Payment did not complete. You can return to checkout and try again.
          </p>
        ) : null}
        {order?.status === "paid" &&
        order.fulfillmentStatus === "refund_pending" ? (
          <p className={styles.status}>
            Your payment was received, but one or more items went out of stock
            before confirmation. Our team has flagged your order for a refund —
            please contact support with your order number if you need assistance.
          </p>
        ) : order?.status === "paid" ? (
          <p className={styles.status}>
            Payment successful. Thank you for your order. Your order details are
            below.
          </p>
        ) : null}

        {loading ? <p className={styles.status}>Loading…</p> : null}
        {error ? <p className={styles.error}>{error}</p> : null}
        {statusMsg ? <p className={styles.status}>{statusMsg}</p> : null}

        {order ? (
          <div className={styles.card}>
            <h2>{order.orderNumber}</h2>
            <div className={styles.meta}>
              <div>
                Payment:{" "}
                <strong>{formatStatusLabel(order.status, "pending_payment")}</strong>
              </div>
              <div>
                Fulfillment:{" "}
                <strong>
                  {formatStatusLabel(order.fulfillmentStatus, "awaiting_payment")}
                </strong>
              </div>
              {order.payment?.merchTxnId ? (
                <div>
                  Merchant txn: <strong>{order.payment.merchTxnId}</strong>
                </div>
              ) : null}
              {order.payment?.atomTxnId || order.payment?.gatewayPaymentId ? (
                <div>
                  Gateway txn:{" "}
                  <strong>
                    {order.payment.atomTxnId || order.payment.gatewayPaymentId}
                  </strong>
                </div>
              ) : null}
              {order.delivery?.trackingNumber ? (
                <div>
                  Tracking: <strong>{order.delivery.trackingNumber}</strong>
                </div>
              ) : null}
            </div>

            <h3 className={styles.sectionTitle}>Customer details</h3>
            <div className={styles.meta}>
              <div>
                Name: <strong>{order.customer.name}</strong>
              </div>
              <div>
                Email: <strong>{order.customer.email}</strong>
              </div>
              {order.customer.phone ? (
                <div>
                  Phone: <strong>{order.customer.phone}</strong>
                </div>
              ) : null}
              {(order.customer.address ||
                order.customer.city ||
                order.customer.pincode) && (
                <div>
                  Delivery:{" "}
                  <strong>
                    {[
                      order.customer.address,
                      order.customer.city,
                      order.customer.pincode,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </strong>
                </div>
              )}
            </div>

            <h3 className={styles.sectionTitle}>Products</h3>
            <ul className={styles.list}>
              {order.items.map((item, idx) => (
                <li key={`${item.name}-${idx}`}>
                  <span>
                    {item.name} × {item.quantity}
                  </span>
                  <span>{formatINR(item.lineTotal)}</span>
                </li>
              ))}
            </ul>
            <p className={styles.total}>
              Books · {formatINR(order.subtotal)}
            </p>
            <p className={styles.total}>
              Delivery · {formatINR(order.deliveryCharge)}
            </p>
            <p className={styles.total}>Total · {formatINR(order.total)}</p>
          </div>
        ) : null}

        <div className={styles.actions}>
          {order?.status === "pending_payment" ? (
            <button
              type="button"
              className={styles.btn}
              disabled={checking}
              onClick={() => void checkPaymentStatus()}
            >
              {checking ? "Checking…" : "Check payment status"}
            </button>
          ) : null}
          {order?.status === "failed" || order?.status === "cancelled" ? (
            <button
              type="button"
              className={styles.btn}
              disabled={checking}
              onClick={retryPayment}
            >
              Try checkout again
            </button>
          ) : null}
          <Link className={styles.btn} href="/shop">
            Continue shopping
          </Link>
          <Link className={`${styles.btn} ${styles.btnGhost}`} href="/">
            Home
          </Link>
        </div>
      </main>
    </>
  );
}
