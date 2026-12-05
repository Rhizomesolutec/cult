import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { getCartSessionId } from "@/lib/commerce";
import { Order } from "@/lib/models/Order";
import {
  createOrderAccessToken,
  issueOrderViewToken,
} from "@/lib/payments/nttdata/order-access";
import {
  customerPaymentsEnabled,
  getRazorpayClient,
  getRazorpayConfig,
  toPaise,
} from "@/lib/payments/razorpay/config";
import { payableAmount } from "@/lib/pricing";

export const runtime = "nodejs";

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
    if (order.status === "cancelled") {
      return NextResponse.json(
        { error: "Order is cancelled and cannot be paid" },
        { status: 400 },
      );
    }

    // Amount comes only from trusted server-side order data.
    const amount = toPaise(payableAmount(order));
    if (!Number.isInteger(amount) || amount < 100) {
      return NextResponse.json({ error: "Invalid order amount" }, { status: 400 });
    }
    const currency = "INR";

    let razorpayOrderId = order.payment?.razorpayOrderId || "";
    const reusable =
      razorpayOrderId &&
      order.payment?.razorpayAmount === amount &&
      order.payment?.provider === "razorpay";

    if (!reusable) {
      const rzp = getRazorpayClient();
      const created = await rzp.orders.create({
        amount,
        currency,
        receipt: order.orderNumber.slice(0, 40),
        notes: { orderId: String(order._id), orderNumber: order.orderNumber },
      });
      razorpayOrderId = created.id;
      await Order.updateOne(
        { _id: order._id, status: { $ne: "paid" } },
        {
          $set: {
            status: "pending_payment",
            fulfillmentStatus: "awaiting_payment",
            "payment.provider": "razorpay",
            "payment.razorpayOrderId": razorpayOrderId,
            "payment.razorpayAmount": amount,
            "payment.razorpayPaymentId": "",
            "payment.lastStatusCode": "created",
            "payment.lastStatusMessage": "Awaiting customer payment",
          },
        },
      );
    } else if (order.status === "failed") {
      await Order.updateOne(
        { _id: order._id, status: "failed" },
        { $set: { status: "pending_payment", fulfillmentStatus: "awaiting_payment" } },
      );
    }

    return NextResponse.json({
      keyId: config.keyId,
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
