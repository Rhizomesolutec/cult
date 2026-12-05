import { Schema, models, model, type HydratedDocument, type Model } from "mongoose";
import type { TestPaymentStatus } from "@/lib/payments/razorpay/test-mode";

/**
 * Isolated admin Razorpay TEST transaction. Deliberately has no relation to the
 * Order, Product or email collections.
 */
export type RazorpayTestPaymentAttrs = {
  label: "TEST";
  razorpayOrderId: string;
  razorpayPaymentId: string;
  /** Amount in paise */
  amount: number;
  currency: string;
  status: TestPaymentStatus;
  createdBy: string;
  browserVerifiedAt?: Date;
  webhook: {
    verified: boolean;
    lastEvent: string;
    receivedAt?: Date;
    count: number;
  };
  processedEventIds: string[];
  lastError: string;
};

const RazorpayTestPaymentSchema = new Schema<RazorpayTestPaymentAttrs>(
  {
    label: { type: String, enum: ["TEST"], default: "TEST" },
    razorpayOrderId: { type: String, required: true, unique: true, index: true },
    razorpayPaymentId: { type: String, default: "" },
    amount: { type: Number, required: true, min: 100 },
    currency: { type: String, default: "INR" },
    status: {
      type: String,
      enum: ["created", "authorized", "paid", "failed"],
      default: "created",
    },
    createdBy: { type: String, default: "" },
    browserVerifiedAt: { type: Date },
    webhook: {
      verified: { type: Boolean, default: false },
      lastEvent: { type: String, default: "" },
      receivedAt: { type: Date },
      count: { type: Number, default: 0 },
    },
    processedEventIds: { type: [String], default: [] },
    lastError: { type: String, default: "" },
  },
  { timestamps: true, collection: "razorpay_test_payments" },
);

export type RazorpayTestPaymentDocument = HydratedDocument<RazorpayTestPaymentAttrs>;
export type RazorpayTestPaymentModel = Model<RazorpayTestPaymentAttrs>;

export const RazorpayTestPayment: RazorpayTestPaymentModel =
  (models.RazorpayTestPayment as RazorpayTestPaymentModel) ||
  model<RazorpayTestPaymentAttrs>("RazorpayTestPayment", RazorpayTestPaymentSchema);
