"use client";

import { useCallback, useEffect, useState } from "react";
import { AdminShell } from "../AdminShell";
import styles from "../admin.module.css";

type TestPayment = {
  label: "TEST";
  razorpayOrderId: string;
  razorpayPaymentId: string | null;
  amount: number;
  currency: string;
  status: "created" | "authorized" | "paid" | "failed";
  browserVerifiedAt: string | null;
  webhook: {
    verified: boolean;
    lastEvent: string | null;
    receivedAt: string | null;
    count: number;
  };
  lastError: string | null;
  createdAt: string | null;
};

type Overview = {
  testMode: boolean;
  configured: boolean;
  reason: string | null;
  webhookSecretConfigured: boolean;
  docsUrl: string;
  latest: TestPayment | null;
};

type RazorpayCheckout = {
  open: () => void;
  on: (
    event: "payment.failed",
    cb: (r: { error?: { description?: string } }) => void,
  ) => void;
};

type RazorpayWindow = Window & {
  Razorpay?: new (options: Record<string, unknown>) => RazorpayCheckout;
};

const REASONS: Record<string, string> = {
  disabled: "Disabled — set RAZORPAY_ADMIN_TEST_ENABLED=true",
  missing_keys: "Razorpay TEST keys are not configured",
  live_key_rejected: "A live key was supplied and has been rejected",
};

function loadCheckoutScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    if ((window as RazorpayWindow).Razorpay) {
      resolve();
      return;
    }
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Could not load Razorpay Checkout"));
    document.body.appendChild(s);
  });
}

export default function AdminRazorpayTestPage() {
  const [info, setInfo] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/razorpay-test", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load");
      setInfo(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data fetch
    void load();
  }, [load]);

  const initiate = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/admin/razorpay-test/create", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not start test payment");

      await loadCheckoutScript();
      const Ctor = (window as RazorpayWindow).Razorpay;
      if (!Ctor) throw new Error("Razorpay Checkout did not load");

      await new Promise<void>((resolve, reject) => {
        const rzp = new Ctor({
          key: data.keyId,
          amount: data.amount,
          currency: data.currency,
          order_id: data.razorpayOrderId,
          name: "CultScribe (TEST)",
          description: "Admin test payment",
          theme: { color: "#c41230" },
          handler: (response: Record<string, string>) => {
            void (async () => {
              try {
                const v = await fetch("/api/admin/razorpay-test/verify", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(response),
                });
                const vd = await v.json();
                if (!v.ok) throw new Error(vd.error || "Verification failed");
                resolve();
              } catch (e) {
                reject(e);
              }
            })();
          },
          modal: { ondismiss: () => reject(new Error("Checkout closed")) },
        });
        rzp.on("payment.failed", (f) =>
          setError(f.error?.description || "Payment failed"),
        );
        rzp.open();
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Test payment failed");
    } finally {
      setBusy(false);
      await load();
    }
  };

  const p = info?.latest;
  return (
    <AdminShell>
      <h1 className={styles.pageTitle}>Razorpay Test Payments</h1>
      <p className={styles.pageLead}>
        Admin-only Razorpay <strong>TEST</strong> payments (₹10). These records
        are isolated from customer orders, stock and emails. Customer checkout
        is unchanged.
      </p>

      {error ? <p className={styles.error}>{error}</p> : null}

      {info ? (
        <>
          <section className={styles.panel}>
            <h2>Configuration</h2>
            <div className={styles.orderMeta}>
              <div>
                Test Mode: <strong>{info.testMode ? "Enabled" : "Disabled"}</strong>
              </div>
              <div>
                Test payment configuration:{" "}
                <strong>
                  {info.configured
                    ? "Ready"
                    : REASONS[info.reason || ""] || "Not configured"}
                </strong>
              </div>
              <div>
                Test webhook secret:{" "}
                <strong>
                  {info.webhookSecretConfigured ? "Configured" : "Not configured"}
                </strong>
              </div>
            </div>
            <p className={styles.muted} style={{ marginTop: "1rem" }}>
              Use Razorpay&apos;s official test details:{" "}
              <a href={info.docsUrl} target="_blank" rel="noopener noreferrer">
                test card &amp; UPI documentation
              </a>
              . Never enter real card details.
            </p>
            <button
              type="button"
              className={styles.btn}
              disabled={busy || !info.configured}
              onClick={() => void initiate()}
              style={{ marginTop: "1rem" }}
            >
              {busy ? "Waiting for payment…" : "Initiate Test Payment"}
            </button>
          </section>

          <section className={styles.panel}>
            <h2>Latest test payment</h2>
            {p ? (
              <div className={styles.orderMeta}>
                <div>
                  Status: <strong>{p.status.toUpperCase()}</strong> (TEST)
                </div>
                <div>
                  Razorpay test order ID: <strong>{p.razorpayOrderId}</strong>
                </div>
                <div>
                  Razorpay test payment ID:{" "}
                  <strong>{p.razorpayPaymentId || "—"}</strong>
                </div>
                <div>
                  Browser verification:{" "}
                  <strong>{p.browserVerifiedAt ? "Verified" : "Not verified"}</strong>
                </div>
                <div>
                  Webhook:{" "}
                  <strong>
                    {p.webhook.verified
                      ? `Verified — ${p.webhook.lastEvent} (${p.webhook.count} event${p.webhook.count === 1 ? "" : "s"})`
                      : "Not received yet"}
                  </strong>
                </div>
                {p.lastError ? (
                  <div>
                    Last error: <strong>{p.lastError}</strong>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className={styles.muted}>No test payments yet.</p>
            )}
            <button
              type="button"
              className={`${styles.btn} ${styles.btnGhost}`}
              onClick={() => void load()}
              style={{ marginTop: "1rem" }}
            >
              Refresh
            </button>
          </section>
        </>
      ) : (
        !error && <p className={styles.muted}>Loading…</p>
      )}
    </AdminShell>
  );
}
