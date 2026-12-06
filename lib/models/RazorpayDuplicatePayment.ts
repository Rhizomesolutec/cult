import {
  Schema,
  models,
  model,
  type HydratedDocument,
  type Model,
  type Types,
} from "mongoose";

export type DuplicatePaymentStatus = "pending_review" | "refunded" | "resolved";

/**
 * Durable audit record for a second distinct captured Razorpay payment received
 * for an order that was already paid (either by an earlier Razorpay payment or
 * by another payment provider). Unique on `duplicatePaymentId` so webhook
 * retries and concurrent deliveries never create duplicate records.
 */
export type RazorpayDuplicatePaymentAttrs = {
  orderId: Types.ObjectId;
  razorpayOrderId: string;
  originalProvider: string;
  originalPaymentId: string;
  duplicatePaymentId: string;
  /** Captured amount in paise */
  amount: number;
  currency: string;
  detectedAt: Date;
  status: DuplicatePaymentStatus;
  notes?: string;
};

const RazorpayDuplicatePaymentSchema = new Schema<RazorpayDuplicatePaymentAttrs>(
  {
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    razorpayOrderId: { type: String, required: true, default: "" },
    originalProvider: { type: String, default: "" },
    originalPaymentId: { type: String, default: "" },
    duplicatePaymentId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, default: "INR" },
    detectedAt: { type: Date, required: true },
    status: {
      type: String,
      enum: ["pending_review", "refunded", "resolved"],
      default: "pending_review",
      index: true,
    },
    notes: { type: String, default: "" },
  },
  { timestamps: true, collection: "razorpay_duplicate_payments" },
);

export type RazorpayDuplicatePaymentDocument =
  HydratedDocument<RazorpayDuplicatePaymentAttrs>;
export type RazorpayDuplicatePaymentModel = Model<RazorpayDuplicatePaymentAttrs>;

export const RazorpayDuplicatePayment: RazorpayDuplicatePaymentModel =
  (models.RazorpayDuplicatePayment as RazorpayDuplicatePaymentModel) ||
  model<RazorpayDuplicatePaymentAttrs>(
    "RazorpayDuplicatePayment",
    RazorpayDuplicatePaymentSchema,
  );
