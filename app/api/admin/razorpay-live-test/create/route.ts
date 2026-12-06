import crypto from "crypto";
import { NextResponse } from "next/server";
import Razorpay from "razorpay";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import { RazorpayLiveTestPayment } from "@/lib/models/RazorpayLiveTestPayment";
import {
  ADMIN_LIVE_TEST_AMOUNT_PAISE,
  ADMIN_LIVE_TEST_CURRENCY,
  getAdminLiveTestConfig,
} from "@/lib/payments/razorpay/live-test-mode";

export const runtime = "nodejs";

/**
 * Admin-only: create an isolated ₹1.00 (100 paise) Razorpay LIVE test order.
 * Amount and currency are strictly fixed server-side and never read from the client.
 */
export async function POST() {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const cfg = getAdminLiveTestConfig();
  if (!cfg.ok) {
    const message =
      cfg.reason === "live_disabled"
        ? "Razorpay live mode is disabled (RAZORPAY_ALLOW_LIVE must be true)."
        : cfg.reason === "test_key_rejected"
          ? "Razorpay TEST keys are rejected for LIVE tests. Configure LIVE keys (rzp_live_)."
          : cfg.reason === "invalid_key_format" || cfg.reason === "invalid_credentials"
            ? "Invalid Razorpay LIVE credentials."
            : "Razorpay LIVE keys are not configured.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    await connectDB();
    const rzp = new Razorpay({ key_id: cfg.keyId, key_secret: cfg.keySecret });
    const nonce = crypto.randomBytes(4).toString("hex").toUpperCase();
    const receipt =
      `LIVE-TEST-${Date.now().toString(36).toUpperCase()}-${nonce}`.slice(0, 40);

    const created = await rzp.orders.create({
      amount: ADMIN_LIVE_TEST_AMOUNT_PAISE,
      currency: ADMIN_LIVE_TEST_CURRENCY,
      receipt,
      notes: {
        purpose: "admin_live_test",
        label: "LIVE_TEST",
        admin: admin.username,
      },
    });

    await RazorpayLiveTestPayment.create({
      label: "LIVE_TEST",
      razorpayOrderId: created.id,
      amount: ADMIN_LIVE_TEST_AMOUNT_PAISE,
      currency: ADMIN_LIVE_TEST_CURRENCY,
      status: "created",
      createdBy: admin.username,
    });

    return NextResponse.json({
      keyId: cfg.keyId,
      razorpayOrderId: created.id,
      amount: ADMIN_LIVE_TEST_AMOUNT_PAISE,
      currency: ADMIN_LIVE_TEST_CURRENCY,
    });
  } catch (error) {
    console.error(
      "[admin/razorpay-live-test/create]",
      error instanceof Error ? error.message : "unknown",
    );
    return NextResponse.json(
      { error: "Failed to create live test payment" },
      { status: 500 },
    );
  }
}
