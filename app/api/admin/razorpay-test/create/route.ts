import { NextResponse } from "next/server";
import Razorpay from "razorpay";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import { RazorpayTestPayment } from "@/lib/models/RazorpayTestPayment";
import {
  ADMIN_TEST_AMOUNT_PAISE,
  ADMIN_TEST_CURRENCY,
  getAdminTestConfig,
} from "@/lib/payments/razorpay/test-mode";

export const runtime = "nodejs";

/** Admin-only: create an isolated Razorpay TEST order (fixed server-side amount). */
export async function POST() {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const cfg = getAdminTestConfig();
  if (!cfg.ok) {
    const message =
      cfg.reason === "disabled"
        ? "Admin test payments are disabled (RAZORPAY_ADMIN_TEST_ENABLED)."
        : cfg.reason === "live_key_rejected"
          ? "Live Razorpay keys are rejected. Configure TEST keys (rzp_test_)."
          : "Razorpay TEST keys are not configured.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    await connectDB();
    const rzp = new Razorpay({ key_id: cfg.keyId, key_secret: cfg.keySecret });
    const created = await rzp.orders.create({
      amount: ADMIN_TEST_AMOUNT_PAISE,
      currency: ADMIN_TEST_CURRENCY,
      receipt: `TEST-${Date.now().toString(36).toUpperCase()}`.slice(0, 40),
      notes: { purpose: "admin_test", label: "TEST" },
    });
    await RazorpayTestPayment.create({
      label: "TEST",
      razorpayOrderId: created.id,
      amount: ADMIN_TEST_AMOUNT_PAISE,
      currency: ADMIN_TEST_CURRENCY,
      status: "created",
      createdBy: admin.username,
    });
    return NextResponse.json({
      keyId: cfg.keyId,
      razorpayOrderId: created.id,
      amount: ADMIN_TEST_AMOUNT_PAISE,
      currency: ADMIN_TEST_CURRENCY,
    });
  } catch (error) {
    console.error(
      "[admin/razorpay-test/create]",
      error instanceof Error ? error.message : "unknown",
    );
    return NextResponse.json(
      { error: "Failed to create test payment" },
      { status: 500 },
    );
  }
}
