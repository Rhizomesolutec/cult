"use client";

import Image from "next/image";
import Link from "next/link";
import { FormEvent, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { SiteHeader } from "@/app/components/SiteHeader";
import { useCart } from "@/components/CartProvider";
import { formatINR } from "@/lib/commerce-client";
import styles from "./page.module.css";

type RazorpayHandlerResponse = {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
};

type RazorpayCheckoutOptions = {
  key: string;
  amount: number;
  currency: string;
  order_id: string;
  name: string;
  description: string;
  prefill: { name: string; email: string; contact: string };
  theme: { color: string };
  handler: (response: RazorpayHandlerResponse) => void;
  modal: { ondismiss: () => void };
};

type RazorpayInstance = {
  open: () => void;
  on: (
    event: "payment.failed",
    cb: (response: { error?: { description?: string } }) => void,
  ) => void;
};

type CheckoutStage = "idle" | "creating" | "opening" | "verifying";

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayCheckoutOptions) => RazorpayInstance;
  }
}

const RAZORPAY_CHECKOUT_JS = "https://checkout.razorpay.com/v1/checkout.js";

function loadRazorpayScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) {
      resolve();
      return;
    }
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${RAZORPAY_CHECKOUT_JS}"]`,
    );
    if (existing) {
      existing.addEventListener(
        "load",
        () => {
          if (window.Razorpay) resolve();
          else reject(new Error("Payment window failed to initialize."));
        },
        { once: true },
      );
      existing.addEventListener(
        "error",
        () =>
          reject(
            new Error("Could not load the payment window. Please try again."),
          ),
        { once: true },
      );
      return;
    }

    const script = document.createElement("script");
    script.src = RAZORPAY_CHECKOUT_JS;
    script.async = true;
    script.onload = () => {
      if (window.Razorpay) resolve();
      else reject(new Error("Payment window failed to initialize."));
    };
    script.onerror = () =>
      reject(new Error("Could not load the payment window. Please try again."));
    document.head.appendChild(script);
  });
}

function buttonLabel(stage: CheckoutStage, total: number): string {
  if (stage === "creating") return "Creating order…";
  if (stage === "opening") return "Opening Razorpay…";
  if (stage === "verifying") return "Verifying payment…";
  return `Pay ${formatINR(total)} with Razorpay`;
}

export default function CheckoutPage() {
  const router = useRouter();
  const { cart, loading, refresh } = useCart();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [pincode, setPincode] = useState("");
  const [stage, setStage] = useState<CheckoutStage>("idle");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const attemptRef = useRef(0);

  const busy = stage !== "idle";

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;

    const cleanPhone = phone.replace(/\D/g, "");
    if (cleanPhone.length < 10) {
      setError("Please enter a valid 10-digit phone number.");
      return;
    }
    const cleanPincode = pincode.trim();
    if (cleanPincode.length < 4) {
      setError("Please enter a valid pincode.");
      return;
    }

    setError("");
    setNotice("");
    setStage("creating");
    const attempt = ++attemptRef.current;

    try {
      // 1. Create or reuse a server-priced CultScribe order (never sends totals).
      const checkoutRes = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          phone: phone.trim(),
          address: address.trim(),
          city: city.trim(),
          pincode: cleanPincode,
        }),
      });
      const checkoutData = await checkoutRes.json();
      if (!checkoutRes.ok) {
        throw new Error(checkoutData.error || "Could not create order.");
      }

      const order = checkoutData.order as { id: string; orderNumber: string };

      // 2. Create or reuse a Razorpay order on the server using trusted order totals.
      const rzpRes = await fetch("/api/payments/razorpay/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id }),
      });
      const rzpData = await rzpRes.json();

      if (!rzpRes.ok) {
        if (rzpRes.status === 403) {
          throw new Error(
            "Online payments are currently unavailable. Please try again later.",
          );
        }
        throw new Error(rzpData.error || "Could not start payment.");
      }

      if (rzpData.alreadyPaid) {
        await refresh();
        const access =
          typeof rzpData.access === "string" ? rzpData.access.trim() : "";
        router.push(
          access
            ? `/order/${order.id}?access=${encodeURIComponent(access)}`
            : `/order/${order.id}`,
        );
        return;
      }

      // 3. Load and open Razorpay Standard Checkout.
      if (attempt === attemptRef.current) setStage("opening");
      await loadRazorpayScript();
      const RazorpayCtor = window.Razorpay;
      if (!RazorpayCtor) {
        throw new Error("Payment window did not load. Please try again.");
      }

      await new Promise<void>((resolve, reject) => {
        let handled = false;

        const rzp = new RazorpayCtor({
          key: String(rzpData.keyId),
          amount: Number(rzpData.amount),
          currency: String(rzpData.currency),
          order_id: String(rzpData.razorpayOrderId),
          name: "CultScribe",
          description: `Order ${String(rzpData.orderNumber)}`,
          prefill: {
            name: String(rzpData.customer?.name || name.trim()),
            email: String(rzpData.customer?.email || email.trim()),
            contact: String(rzpData.customer?.phone || phone.trim()),
          },
          theme: { color: "#c41230" },
          handler: (response) => {
            handled = true;
            if (attempt === attemptRef.current) {
              setStage("verifying");
              setError("");
            }
            void (async () => {
              try {
                // 4. Verify signature and payment status server-side before confirming.
                const verifyRes = await fetch("/api/payments/razorpay/verify", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    orderId: order.id,
                    razorpay_payment_id: response.razorpay_payment_id,
                    razorpay_order_id: response.razorpay_order_id,
                    razorpay_signature: response.razorpay_signature,
                  }),
                });
                const verifyData = await verifyRes.json();

                if (verifyRes.status === 202) {
                  setNotice(
                    "Your payment is awaiting final confirmation. Redirecting to your order page…",
                  );
                  router.push(`/order/${order.id}`);
                  resolve();
                  return;
                }

                if (verifyRes.status === 409 && verifyData.duplicatePayment) {
                  reject(
                    new Error(
                      verifyData.error ||
                        "This order was already paid. The duplicate charge has been recorded for review.",
                    ),
                  );
                  return;
                }

                if (!verifyRes.ok || !verifyData.verified) {
                  reject(
                    new Error(
                      verifyData.error ||
                        "Payment verification failed. Please check your order or try again.",
                    ),
                  );
                  return;
                }

                // Server transaction has cleared the cart; sync local cart state.
                await refresh();
                const access =
                  typeof verifyData.access === "string"
                    ? verifyData.access.trim()
                    : "";
                router.push(
                  access
                    ? `/order/${order.id}?access=${encodeURIComponent(access)}`
                    : `/order/${order.id}`,
                );
                resolve();
              } catch (err) {
                reject(err);
              }
            })();
          },
          modal: {
            ondismiss: () => {
              if (!handled) {
                reject(
                  new Error(
                    "Payment was cancelled. Your cart is still saved — you can try again.",
                  ),
                );
              }
            },
          },
        });

        rzp.on("payment.failed", (failure) => {
          if (attempt === attemptRef.current) {
            setError(
              failure.error?.description ||
                "Payment failed. Please try another payment method.",
            );
          }
        });

        rzp.open();
      });
    } catch (err) {
      if (attempt === attemptRef.current) {
        setError(err instanceof Error ? err.message : "Checkout failed.");
      }
    } finally {
      if (attempt === attemptRef.current) {
        setStage("idle");
      }
    }
  };

  return (
    <>
      <SiteHeader />
      <main className={styles.page}>
        <span className={styles.eyebrow}>Checkout</span>
        <h1 className={styles.title}>Secure payment</h1>
        <p className={styles.lead}>
          Enter your delivery details and pay securely via UPI, cards, or net
          banking. Your order is confirmed as soon as payment is verified.
        </p>

        {loading ? <p className={styles.lead}>Loading…</p> : null}

        {!loading && cart.items.length === 0 ? (
          <p className={styles.lead}>
            Nothing to checkout.{" "}
            <Link className={styles.link} href="/shop">
              Go to shop
            </Link>
          </p>
        ) : null}

        {cart.items.length > 0 ? (
          <div className={styles.panelLight}>
            <div className={styles.summary}>
              <h2>Order summary</h2>
              <ul className={styles.summaryList}>
                {cart.items.map((item) => (
                  <li key={item.productId} className={styles.summaryItem}>
                    <div className={styles.summaryProduct}>
                      <div className={styles.summaryThumb}>
                        <Image
                          src={item.image}
                          alt={item.name}
                          fill
                          sizes="56px"
                          className={styles.summaryThumbImg}
                        />
                      </div>
                      <div className={styles.summaryMeta}>
                        <span className={styles.summaryName}>{item.name}</span>
                        <span className={styles.summaryQty}>
                          Qty {item.quantity} · {formatINR(item.price)} each
                        </span>
                      </div>
                    </div>
                    <span className={styles.summaryPrice}>
                      {formatINR(item.lineTotal)}
                    </span>
                  </li>
                ))}
              </ul>
              {cart.comboMessage ? (
                <p className={styles.comboNote}>{cart.comboMessage}</p>
              ) : null}
              {cart.comboApplied && cart.comboSavings ? (
                <p className={styles.comboSave}>
                  Combo savings · −{formatINR(cart.comboSavings)}
                </p>
              ) : null}
              <div className={styles.totalsBox}>
                <div className={styles.totalRow}>
                  <span>Books subtotal</span>
                  <span>{formatINR(cart.subtotal)}</span>
                </div>
                <div className={styles.totalRow}>
                  <span>Delivery</span>
                  <span>{formatINR(cart.deliveryCharge)}</span>
                </div>
                <div className={`${styles.totalRow} ${styles.totalFinal}`}>
                  <span>Total payable</span>
                  <span>{formatINR(cart.total)}</span>
                </div>
              </div>
            </div>

            <p className={styles.payBadge}>
              Secured by Razorpay · UPI · Cards · Net banking
            </p>

            {notice ? (
              <p className={styles.note} role="status">
                {notice}
              </p>
            ) : null}
            {error ? (
              <p className={styles.error} role="alert">
                {error}
              </p>
            ) : null}

            <form className={styles.form} onSubmit={(e) => void onSubmit(e)}>
              <label className={styles.label} htmlFor="name">
                Full name
              </label>
              <input
                id="name"
                className={styles.input}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                disabled={busy}
                autoComplete="name"
              />

              <label className={styles.label} htmlFor="email">
                Email
              </label>
              <input
                id="email"
                type="email"
                className={styles.input}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                disabled={busy}
                autoComplete="email"
              />

              <label className={styles.label} htmlFor="phone">
                Phone
              </label>
              <input
                id="phone"
                className={styles.input}
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                autoComplete="tel"
                required
                disabled={busy}
                inputMode="tel"
              />

              <label className={styles.label} htmlFor="address">
                Delivery address
              </label>
              <textarea
                id="address"
                className={styles.textarea}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                autoComplete="street-address"
                required
                disabled={busy}
              />

              <div className={styles.fieldRow}>
                <div className={styles.fieldGroup}>
                  <label className={styles.label} htmlFor="city">
                    City
                  </label>
                  <input
                    id="city"
                    className={styles.input}
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                    autoComplete="address-level2"
                    required
                    disabled={busy}
                  />
                </div>

                <div className={styles.fieldGroup}>
                  <label className={styles.label} htmlFor="pincode">
                    Pincode
                  </label>
                  <input
                    id="pincode"
                    className={styles.input}
                    value={pincode}
                    onChange={(e) => setPincode(e.target.value)}
                    autoComplete="postal-code"
                    required
                    disabled={busy}
                    inputMode="numeric"
                  />
                </div>
              </div>

              <div className={styles.actions}>
                <button
                  className={`${styles.btn} ${styles.btnPay}`}
                  type="submit"
                  disabled={busy}
                >
                  {buttonLabel(stage, cart.total)}
                </button>
                <Link
                  className={`${styles.btn} ${styles.btnGhost}`}
                  href="/cart"
                >
                  Back to cart
                </Link>
              </div>
              <p className={styles.note}>
                Your cart is cleared only after your payment is verified.
              </p>
            </form>
          </div>
        ) : null}
      </main>
    </>
  );
}
