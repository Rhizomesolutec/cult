import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin-auth";
import { connectDB } from "@/lib/db";
import {
  notifyOrderDelivered,
  notifyOrderShipped,
} from "@/lib/email/order-notifications";
import { Order } from "@/lib/models/Order";
import { chargeForOrder } from "@/lib/pricing";
import mongoose from "mongoose";

type Params = { params: Promise<{ id: string }> };

const ALLOWED_ADMIN_TRANSITIONS = new Set([
  "confirmed",
  "packed",
  "shipped",
  "delivered",
]);

const FULFILLABLE_STATUSES = new Set([
  "confirmed",
  "packed",
  "shipped",
  "delivered",
]);

export async function PATCH(req: Request, { params }: Params) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { id } = await params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: "Invalid order id" }, { status: 400 });
    }

    const body = (await req.json()) as {
      fulfillmentStatus?: string;
      agencyName?: string;
      agencyEmail?: string;
      trackingNumber?: string;
      notes?: string;
    };

    const next = body.fulfillmentStatus;
    if (next !== undefined && !ALLOWED_ADMIN_TRANSITIONS.has(next)) {
      return NextResponse.json(
        { error: "Invalid fulfillment status" },
        { status: 400 },
      );
    }

    await connectDB();
    const order = await Order.findById(id);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    // Enforce server-side fulfillment transition guards BEFORE saving any changes.
    if (next !== undefined) {
      if (
        order.fulfillmentStatus === "refund_pending" ||
        order.payment?.refundRequired === true
      ) {
        return NextResponse.json(
          {
            error:
              "Refund-pending orders cannot be packed, shipped, or delivered. Issue the refund in the Razorpay Dashboard.",
          },
          { status: 409 },
        );
      }

      if (order.status !== "paid") {
        return NextResponse.json(
          { error: "Unpaid orders cannot be updated to this fulfillment status" },
          { status: 409 },
        );
      }

      if (!FULFILLABLE_STATUSES.has(order.fulfillmentStatus)) {
        return NextResponse.json(
          {
            error: `Orders in "${order.fulfillmentStatus}" state cannot be transitioned to "${next}"`,
          },
          { status: 409 },
        );
      }
    }

    if (body.agencyName !== undefined) {
      order.delivery.agencyName = body.agencyName.trim();
    }
    if (body.agencyEmail !== undefined) {
      order.delivery.agencyEmail = body.agencyEmail.trim();
    }
    if (body.trackingNumber !== undefined) {
      order.delivery.trackingNumber = body.trackingNumber.trim();
    }
    if (body.notes !== undefined) {
      order.delivery.notes = body.notes.trim();
    }

    if (next === "packed" || next === "confirmed") {
      order.fulfillmentStatus = next;
      await order.save();
    } else if (next === "shipped") {
      await notifyOrderShipped(order);
    } else if (next === "delivered") {
      await notifyOrderDelivered(order);
    } else {
      // Delivery-field-only update: never alters payment or fulfillment status.
      await order.save();
    }

    const money = chargeForOrder(order);
    return NextResponse.json({
      order: {
        id: String(order._id),
        orderNumber: order.orderNumber,
        status: order.status,
        fulfillmentStatus: order.fulfillmentStatus,
        customer: order.customer,
        delivery: order.delivery,
        emailLog: order.emailLog,
        payment: order.payment,
        subtotal: order.subtotal,
        deliveryCharge: money.deliveryCharge,
        total: money.total,
        items: order.items,
      },
    });
  } catch (error) {
    console.error("[PATCH /api/admin/orders/:id]", error);
    return NextResponse.json(
      { error: "Failed to update order" },
      { status: 500 },
    );
  }
}
