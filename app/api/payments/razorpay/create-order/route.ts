import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { getCartSessionId } from "@/lib/commerce";
import { Order, type OrderDocument } from "@/lib/models/Order";
import {
  createOrderAccessToken,
  issueOrderViewToken,
} from "@/lib/payments/nttdata/order-access";
import {
  customerPaymentsEnabled,
  getRazorpayConfig,
  toPaise,
} from "@/lib/payments/razorpay/config";
import { getOrCreateCustomerRazorpayOrder } from "@/lib/payments/razorpay/create-order-lock";
import { payableAmount } from "@/lib/pricing";

export const runtime = "nodejs";

async function alreadyPaidResponse(order: OrderDocument) {
  let access = "";
  try {
    access = await issueOrderViewToken(order);
  } catch {
    access = createOrderAccessToken(String(order._id), order.sessionId);
  }
  return NextResponse.json({
    alreadyPaid: true,
    orderId: String(order._id),
    access,
  });
}

function checkoutPayload(
  keyId: string,
  order: OrderDocument,
  razorpayOrderId: string,
  amount: number,
  currency: string,
) {
  return NextResponse.json({
    keyId,
    razorpayOrderId,
    amount,
    currency,
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    customer: {
      name: order.customer.name,
      email: order.customer.email,
      phone: order.customer.phone || "",
    },
  });
}

export async function POST(req: Request) {
  // Customer Razorpay payments are disabled; only the admin test flow is live.
  if (!customerPaymentsEnabled()) {
    return NextResponse.json({ error: "Not available" }, { status: 403 });
  }
  try {
    const body = (await req.json()) as { orderId?: string };
    const orderId = body.orderId?.trim();
    if (!orderId) {
      return NextResponse.json({ error: "orderId is required" }, { status: 400 });
    }

    let config;
    try {
      config = getRazorpayConfig();
    } catch {
      return NextResponse.json(
        { error: "Online payment is not available right now" },
        { status: 503 },
      );
    }

    await connectDB();
    const order = await Order.findById(orderId);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    const sessionId = await getCartSessionId();
    if (!sessionId || order.sessionId !== sessionId) {
      return NextResponse.json({ error: "Unauthorized order" }, { status: 403 });
    }

    if (order.status === "paid") {
      return alreadyPaidResponse(order);
    }
    if (order.status === "cancelled") {
      return NextResponse.json(
        { error: "Order is cancelled and cannot be paid" },
        { status: 400 },
      );
    }
    if (order.payment?.provider !== "razorpay") {
      return NextResponse.json(
        { error: "This order uses a different payment provider and cannot be paid with Razorpay" },
        { status: 409 },
      );
    }

    // Amount and currency come only from trusted server-side order data.
    const amount = toPaise(payableAmount(order));
    if (!Number.isInteger(amount) || amount < 100) {
      return NextResponse.json({ error: "Invalid order amount" }, { status: 400 });
    }
    const currency = (order.currency || "INR").trim().toUpperCase();
    if (currency !== "INR") {
      return NextResponse.json({ error: "Unsupported currency" }, { status: 400 });
    }

    const outcome = await getOrCreateCustomerRazorpayOrder({
      order,
      amount,
      currency,
      lockConfig: process.env.VITEST ? { pollDelayMs: 15 } : undefined,
    });

    switch (outcome.kind) {
      case "ok":
        return checkoutPayload(
          config.keyId,
          outcome.order,
          outcome.razorpayOrderId,
          amount,
          currency,
        );
      case "already_paid":
        return alreadyPaidResponse(outcome.order);
      case "cancelled":
        return NextResponse.json(
          { error: "Order is cancelled and cannot be paid" },
          { status: 400 },
        );
      case "not_found":
        return NextResponse.json({ error: "Order not found" }, { status: 404 });
      case "in_progress":
        return NextResponse.json(
          { error: "Payment initiation is already in progress. Please try again." },
          { status: 409 },
        );
      case "uncertain":
        console.warn("[razorpay/create-order] uncertain upstream outcome:", outcome.reason);
        return NextResponse.json(
          { error: "Payment provider response was delayed. Please wait a moment and try again." },
          { status: 503 },
        );
      case "failed":
        console.error("[razorpay/create-order]", outcome.reason);
        return NextResponse.json(
          { error: "Failed to start payment" },
          { status: 500 },
        );
    }
  } catch (error) {
    console.error(
      "[razorpay/create-order]",
      error instanceof Error ? error.message : "unknown",
    );
    return NextResponse.json(
      { error: "Failed to start payment" },
      { status: 500 },
    );
  }
}
