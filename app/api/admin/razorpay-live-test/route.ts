import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import { RazorpayLiveTestPayment } from "@/lib/models/RazorpayLiveTestPayment";
import {
  ADMIN_LIVE_TEST_AMOUNT_PAISE,
  ADMIN_LIVE_TEST_CURRENCY,
  getAdminLiveTestConfig,
} from "@/lib/payments/razorpay/live-test-mode";
import { toAdminLiveTestView } from "@/lib/payments/razorpay/live-test-payments";

export const runtime = "nodejs";

/** Admin-only status of the ₹1.00 Razorpay LIVE payment test. Never returns secrets. */
export async function GET() {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const cfg = getAdminLiveTestConfig();
  let latest = null;
  try {
    await connectDB();
    const record = await RazorpayLiveTestPayment.findOne().sort({ createdAt: -1 });
    latest = record ? toAdminLiveTestView(record) : null;
  } catch {
    return NextResponse.json(
      { error: "Could not load live test payment records" },
      { status: 500 },
    );
  }

  return NextResponse.json({
    liveMode: cfg.ok,
    configured: cfg.ok,
    reason: cfg.ok ? null : cfg.reason,
    webhookSecretConfigured: cfg.ok ? cfg.webhookSecretConfigured : false,
    amountPaise: ADMIN_LIVE_TEST_AMOUNT_PAISE,
    currency: ADMIN_LIVE_TEST_CURRENCY,
    latest,
  });
}
