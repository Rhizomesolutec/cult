import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import { RazorpayTestPayment } from "@/lib/models/RazorpayTestPayment";
import { toAdminView } from "@/lib/payments/razorpay/test-payments";
import {
  getAdminTestConfig,
  RAZORPAY_TEST_DOCS_URL,
} from "@/lib/payments/razorpay/test-mode";

export const runtime = "nodejs";

/** Admin-only status of the Razorpay TEST integration. Never returns secrets. */
export async function GET() {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const cfg = getAdminTestConfig();
  let latest = null;
  try {
    await connectDB();
    const record = await RazorpayTestPayment.findOne().sort({ createdAt: -1 });
    latest = record ? toAdminView(record) : null;
  } catch {
    return NextResponse.json(
      { error: "Could not load test payment records" },
      { status: 500 },
    );
  }

  return NextResponse.json({
    testMode: cfg.ok,
    configured: cfg.ok,
    reason: cfg.ok ? null : cfg.reason,
    webhookSecretConfigured: cfg.ok ? Boolean(cfg.webhookSecret) : false,
    docsUrl: RAZORPAY_TEST_DOCS_URL,
    latest,
  });
}
