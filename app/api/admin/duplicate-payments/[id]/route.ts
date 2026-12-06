import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import { RazorpayDuplicatePayment } from "@/lib/models/RazorpayDuplicatePayment";

export const runtime = "nodejs";

type Params = { params: Promise<{ id: string }> };

// Manual admin review may only toggle between pending_review and resolved.
// "refunded" must NEVER be set manually without a verified Razorpay refund.
const ALLOWED_MANUAL_STATUSES = new Set(["pending_review", "resolved"]);
const MAX_NOTES_LEN = 1000;

export async function PATCH(req: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { id } = await params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json(
        { error: "Invalid duplicate payment id" },
        { status: 400 },
      );
    }

    const body = (await req.json()) as {
      status?: unknown;
      notes?: unknown;
    };

    const updateFields: Record<string, unknown> = {};

    if (body.status !== undefined) {
      if (typeof body.status !== "string") {
        return NextResponse.json({ error: "Invalid status" }, { status: 400 });
      }
      const nextStatus = body.status.trim();
      if (nextStatus === "refunded") {
        return NextResponse.json(
          {
            error:
              "Cannot mark a payment as refunded manually. Issue the refund in the Razorpay Dashboard, then mark the review as resolved with notes.",
          },
          { status: 400 },
        );
      }
      if (!ALLOWED_MANUAL_STATUSES.has(nextStatus)) {
        return NextResponse.json(
          { error: "Invalid review status. Allowed: pending_review, resolved" },
          { status: 400 },
        );
      }
      updateFields.status = nextStatus;
    }

    if (body.notes !== undefined) {
      if (typeof body.notes !== "string") {
        return NextResponse.json({ error: "Invalid notes" }, { status: 400 });
      }
      const trimmedNotes = body.notes.trim();
      if (trimmedNotes.length > MAX_NOTES_LEN) {
        return NextResponse.json(
          { error: `Notes must be at most ${MAX_NOTES_LEN} characters` },
          { status: 400 },
        );
      }
      updateFields.notes = trimmedNotes;
    }

    if (Object.keys(updateFields).length === 0) {
      return NextResponse.json(
        { error: "No valid fields to update" },
        { status: 400 },
      );
    }

    await connectDB();
    // Update ONLY review status and notes; immutable audit fields remain untouched.
    // When changing status, enforce atomically that "refunded" is terminal.
    const filter: { _id: string; status?: { $ne: "refunded" } } =
      updateFields.status !== undefined
        ? { _id: id, status: { $ne: "refunded" } }
        : { _id: id };

    const updated = await RazorpayDuplicatePayment.findOneAndUpdate(
      filter,
      { $set: updateFields },
      { new: true },
    ).lean();

    if (!updated) {
      if (updateFields.status !== undefined) {
        const existing = await RazorpayDuplicatePayment.findById(id).lean();
        if (existing?.status === "refunded") {
          return NextResponse.json(
            {
              error:
                "Refunded duplicate payment records are terminal and their status cannot be changed",
            },
            { status: 409 },
          );
        }
      }
      return NextResponse.json(
        { error: "Duplicate payment record not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({
      record: {
        id: String(updated._id),
        orderId: String(updated.orderId),
        razorpayOrderId: updated.razorpayOrderId || "",
        originalProvider: updated.originalProvider || "",
        originalPaymentId: updated.originalPaymentId || "",
        duplicatePaymentId: updated.duplicatePaymentId,
        amount: updated.amount,
        currency: updated.currency,
        detectedAt: updated.detectedAt,
        status: updated.status,
        notes: updated.notes || "",
        createdAt: (updated as { createdAt?: Date }).createdAt ?? null,
        updatedAt: (updated as { updatedAt?: Date }).updatedAt ?? null,
      },
    });
  } catch (error) {
    console.error("[PATCH /api/admin/duplicate-payments/:id]", error);
    return NextResponse.json(
      { error: "Failed to update duplicate payment" },
      { status: 500 },
    );
  }
}
