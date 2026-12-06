import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import {
  RazorpayDuplicatePayment,
  type DuplicatePaymentStatus,
} from "@/lib/models/RazorpayDuplicatePayment";

export const runtime = "nodejs";

const VALID_STATUSES = new Set<DuplicatePaymentStatus>([
  "pending_review",
  "refunded",
  "resolved",
]);

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function parsePositiveInt(raw: string | null, fallback: number): number | null {
  if (raw === null || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  return parsed >= 1 ? parsed : null;
}

export async function GET(req: Request) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(req.url);
    const statusParam = searchParams.get("status")?.trim() || "";
    const page = parsePositiveInt(searchParams.get("page"), 1);
    const limit = parsePositiveInt(searchParams.get("limit"), DEFAULT_LIMIT);

    if (page === null || limit === null || limit > MAX_LIMIT) {
      return NextResponse.json(
        { error: `Invalid pagination parameters (limit must be 1-${MAX_LIMIT})` },
        { status: 400 },
      );
    }

    const filter: Record<string, unknown> = {};
    if (statusParam && statusParam !== "all") {
      if (!VALID_STATUSES.has(statusParam as DuplicatePaymentStatus)) {
        return NextResponse.json(
          { error: "Invalid status filter" },
          { status: 400 },
        );
      }
      filter.status = statusParam;
    }

    await connectDB();

    const skip = (page - 1) * limit;
    const [records, total, pendingCount] = await Promise.all([
      RazorpayDuplicatePayment.find(filter)
        .sort({ detectedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      RazorpayDuplicatePayment.countDocuments(filter),
      RazorpayDuplicatePayment.countDocuments({ status: "pending_review" }),
    ]);

    return NextResponse.json({
      records: records.map((rec) => ({
        id: String(rec._id),
        orderId: String(rec.orderId),
        razorpayOrderId: rec.razorpayOrderId || "",
        originalProvider: rec.originalProvider || "",
        originalPaymentId: rec.originalPaymentId || "",
        duplicatePaymentId: rec.duplicatePaymentId,
        amount: rec.amount,
        currency: rec.currency,
        detectedAt: rec.detectedAt,
        status: rec.status,
        notes: rec.notes || "",
        createdAt: (rec as { createdAt?: Date }).createdAt ?? null,
        updatedAt: (rec as { updatedAt?: Date }).updatedAt ?? null,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      pendingCount,
    });
  } catch (error) {
    console.error("[GET /api/admin/duplicate-payments]", error);
    return NextResponse.json(
      { error: "Failed to load duplicate payments" },
      { status: 500 },
    );
  }
}
