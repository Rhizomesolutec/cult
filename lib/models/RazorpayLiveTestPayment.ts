import { Schema, models, model, type HydratedDocument, type Model } from "mongoose";
import {
  ADMIN_LIVE_TEST_AMOUNT_PAISE,
  type LiveTestPaymentStatus,
} from "@/lib/payments/razorpay/live-test-mode";

/**
 * Isolated admin Razorpay LIVE test transaction (fixed ₹1.00 / 100 paise).
 * Stored in its own collection (`razorpay_live_test_payments`) and completely
 * isolated from customer Orders, Product inventory, Cart, email notifications,
 * and RazorpayTestPayment (₹10 TEST) records.
 */
export type RazorpayLiveTestPaymentAttrs = {
  label: "LIVE_TEST";
  razorpayOrderId: string;
  razorpayPaymentId: string;
  /** Fixed amount in paise (100 = ₹1.00) */
  amount: number;
  currency: string;
  status: LiveTestPaymentStatus;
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

const RazorpayLiveTestPaymentSchema = new Schema<RazorpayLiveTestPaymentAttrs>(
  {
    label: { type: String, enum: ["LIVE_TEST"], default: "LIVE_TEST" },
    razorpayOrderId: { type: String, required: true, unique: true, index: true },
    razorpayPaymentId: { type: String, default: "" },
    amount: {
      type: Number,
      required: true,
      min: ADMIN_LIVE_TEST_AMOUNT_PAISE,
      max: ADMIN_LIVE_TEST_AMOUNT_PAISE,
      validate: {
        validator: (value: number) => value === ADMIN_LIVE_TEST_AMOUNT_PAISE,
        message: "LIVE test payment amount must be exactly 100 paise",
      },
    },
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
  { timestamps: true, collection: "razorpay_live_test_payments" },
);

export type RazorpayLiveTestPaymentDocument =
  HydratedDocument<RazorpayLiveTestPaymentAttrs>;
export type RazorpayLiveTestPaymentModel = Model<RazorpayLiveTestPaymentAttrs>;

export const RazorpayLiveTestPayment: RazorpayLiveTestPaymentModel =
  (models.RazorpayLiveTestPayment as RazorpayLiveTestPaymentModel) ||
  model<RazorpayLiveTestPaymentAttrs>(
    "RazorpayLiveTestPayment",
    RazorpayLiveTestPaymentSchema,
  );
