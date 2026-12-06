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

type LiveTestPayment = {
  label: "LIVE_TEST";
  razorpayOrderId: string;
  razorpayPaymentId: string | null;
  amount: number;
  currency: string;
  status: "created" | "authorized" | "paid" | "failed";
  createdBy: string | null;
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

type LiveOverview = {
  liveMode: boolean;
  configured: boolean;
  reason: string | null;
  webhookSecretConfigured: boolean;
  amountPaise: number;
  currency: string;
  latest: LiveTestPayment | null;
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

const LIVE_REASONS: Record<string, string> = {
  live_disabled: "Disabled — set RAZORPAY_ALLOW_LIVE=true",
  missing_keys: "Razorpay LIVE keys are not configured",
  test_key_rejected: "A test key (rzp_test_) was supplied — configure rzp_live_",
  invalid_key_format: "Invalid Razorpay LIVE key ID format (must start with rzp_live_)",
  invalid_credentials: "Invalid Razorpay LIVE credentials",
};

function getLiveStageLabel(record: LiveTestPayment): string {
  if (record.status === "failed") return "Payment failed";
  if (record.status === "paid" && record.webhook.verified) {
    return "Webhook received and verified";
  }
  if (record.status === "paid") return "Payment captured and verified";
  return "Payment initiated";
}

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

  const [liveInfo, setLiveInfo] = useState<LiveOverview | null>(null);
  const [liveError, setLiveError] = useState("");
  const [liveBusy, setLiveBusy] = useState(false);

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

  const loadLive = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/razorpay-live-test", {
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load live test status");
      setLiveInfo(data);
    } catch (e) {
      setLiveError(
        e instanceof Error ? e.message : "Failed to load live test status",
      );
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data fetch
    void load();
    void loadLive();
  }, [load, loadLive]);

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

  const initiateLive = async () => {
    if (liveBusy || !liveInfo?.configured) return;
    setLiveBusy(true);
    setLiveError("");
    try {
      const res = await fetch("/api/admin/razorpay-live-test/create", {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Could not start LIVE payment test");
      }

      await loadCheckoutScript();
      const Ctor = (window as RazorpayWindow).Razorpay;
      if (!Ctor) throw new Error("Razorpay Checkout did not load");

      await new Promise<void>((resolve, reject) => {
        const rzp = new Ctor({
          key: data.keyId,
          amount: data.amount,
          currency: data.currency,
          order_id: data.razorpayOrderId,
          name: "CultScribe (ADMIN LIVE TEST)",
          description: "Admin-only ₹1.00 LIVE payment verification",
          theme: { color: "#c41230" },
          handler: (response: Record<string, string>) => {
            void (async () => {
              try {
                const v = await fetch("/api/admin/razorpay-live-test/verify", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(response),
                });
                const vd = await v.json();
                if (!v.ok) throw new Error(vd.error || "Verification failed");
                if (!vd.verified) {
                  throw new Error(
                    "Payment has not been captured yet. Click Refresh to check status.",
                  );
                }
                resolve();
              } catch (e) {
                reject(e);
              }
            })();
          },
          modal: { ondismiss: () => reject(new Error("Checkout closed")) },
        });
        rzp.on("payment.failed", (f) =>
          setLiveError(f.error?.description || "LIVE payment failed"),
        );
        rzp.open();
      });
    } catch (e) {
      setLiveError(
        e instanceof Error ? e.message : "LIVE payment test failed",
      );
    } finally {
      setLiveBusy(false);
      await loadLive();
    }
  };

  const p = info?.latest;
  const lp = liveInfo?.latest;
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

      <section className={styles.panel} aria-label="Razorpay LIVE Payment Test">
        <h2>Razorpay LIVE Payment Test</h2>
        <div className={styles.alertBanner} role="alert">
          <strong>LIVE PAYMENT WARNING:</strong> This initiates an actual
          Razorpay LIVE transaction and charges real money (₹1.00). Use this
          only to verify production checkout, server verification, and webhook
          delivery. Records are isolated from customer orders, inventory, and
          customer emails.
        </div>

        {liveError ? <p className={styles.error}>{liveError}</p> : null}

        {liveInfo ? (
          <>
            <div className={styles.orderMeta}>
              <div>
                Environment: <strong>LIVE</strong>
              </div>
              <div>
                Fixed amount: <strong>₹{(liveInfo.amountPaise / 100).toFixed(2)}</strong>
              </div>
              <div>
                Currency: <strong>{liveInfo.currency}</strong>
              </div>
              <div>
                Purpose: <strong>Admin-only live transaction verification</strong>
              </div>
              <div>
                LIVE test configuration:{" "}
                <strong>
                  {liveInfo.configured
                    ? "Ready"
                    : LIVE_REASONS[liveInfo.reason || ""] || "Not configured"}
                </strong>
              </div>
              <div>
                LIVE webhook secret:{" "}
                <strong>
                  {liveInfo.webhookSecretConfigured
                    ? "Configured"
                    : "Not configured"}
                </strong>
              </div>
            </div>

            <button
              type="button"
              className={styles.btn}
              disabled={liveBusy || !liveInfo.configured}
              onClick={() => void initiateLive()}
              style={{ marginTop: "1rem" }}
            >
              {liveBusy
                ? "Waiting for LIVE payment…"
                : "Initiate ₹1 Live Payment"}
            </button>
          </>
        ) : (
          !liveError && <p className={styles.muted}>Loading LIVE test configuration…</p>
        )}
      </section>

      <section className={styles.panel} aria-label="Latest LIVE test payment">
        <div className={styles.orderHead}>
          <h2>Latest LIVE test payment</h2>
          {lp ? (
            <span
              className={`${styles.badge} ${
                lp.status === "paid"
                  ? styles.badgePaid
                  : lp.status === "failed"
                    ? styles.badgeWarn
                    : styles.badgePending
              }`}
            >
              {getLiveStageLabel(lp)}
            </span>
          ) : null}
        </div>
        {lp ? (
          <div className={styles.orderMeta}>
            <div>
              Label: <strong>{lp.label}</strong>
            </div>
            <div>
              Amount: <strong>₹{(lp.amount / 100).toFixed(2)} {lp.currency}</strong>
            </div>
            <div>
              Payment status: <strong>{lp.status.toUpperCase()}</strong>
            </div>
            <div>
              Razorpay order ID: <strong>{lp.razorpayOrderId}</strong>
            </div>
            <div>
              Razorpay payment ID:{" "}
              <strong>{lp.razorpayPaymentId || "—"}</strong>
            </div>
            <div>
              Browser verification:{" "}
              <strong>
                {lp.browserVerifiedAt ? "Verified" : "Not verified"}
              </strong>
            </div>
            <div>
              Webhook status:{" "}
              <strong>
                {lp.webhook.verified
                  ? `Verified (${lp.webhook.count} event${lp.webhook.count === 1 ? "" : "s"})`
                  : "Not received yet"}
              </strong>
            </div>
            <div>
              Last webhook event:{" "}
              <strong>{lp.webhook.lastEvent || "—"}</strong>
            </div>
            <div>
              Created:{" "}
              <strong>
                {lp.createdAt
                  ? new Date(lp.createdAt).toLocaleString("en-IN")
                  : "—"}
              </strong>
            </div>
            {lp.lastError ? (
              <div>
                Last error: <strong>{lp.lastError}</strong>
              </div>
            ) : null}
          </div>
        ) : (
          <p className={styles.muted}>No LIVE test payments yet.</p>
        )}
        <button
          type="button"
          className={`${styles.btn} ${styles.btnGhost}`}
          onClick={() => void loadLive()}
          style={{ marginTop: "1rem" }}
        >
          Refresh
        </button>
      </section>
    </AdminShell>
  );
}
