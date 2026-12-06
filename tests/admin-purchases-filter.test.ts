import { describe, expect, it } from "vitest";
import {
  isRetainedLivePurchaseOrder,
  RETAINED_LIVE_PURCHASE_ID,
} from "@/app/admin/orders/purchase-filter";

describe("Admin Purchases page Fasil-only LIVE filter", () => {
  it("returns true for Fasil's verified ₹105 LIVE Razorpay order (case-insensitive name/provider)", () => {
    expect(
      isRetainedLivePurchaseOrder({
        id: RETAINED_LIVE_PURCHASE_ID,
        customer: { name: "Fasil" },
        payment: { provider: "razorpay" },
      }),
    ).toBe(true);

    expect(
      isRetainedLivePurchaseOrder({
        id: RETAINED_LIVE_PURCHASE_ID,
        customer: { name: "  FASIL  " },
        payment: { provider: "Razorpay" },
      }),
    ).toBe(true);
  });

  it("returns false for a different order ID even if customer name and provider match", () => {
    expect(
      isRetainedLivePurchaseOrder({
        id: "6ace5893fe33106b3a121fd9",
        customer: { name: "Fasil" },
        payment: { provider: "razorpay" },
      }),
    ).toBe(false);
  });

  it("returns false for a wrong or missing payment provider", () => {
    expect(
      isRetainedLivePurchaseOrder({
        id: RETAINED_LIVE_PURCHASE_ID,
        customer: { name: "Fasil" },
        payment: { provider: "nttdata" },
      }),
    ).toBe(false);

    expect(
      isRetainedLivePurchaseOrder({
        id: RETAINED_LIVE_PURCHASE_ID,
        customer: { name: "Fasil" },
        payment: {},
      }),
    ).toBe(false);
  });

  it("returns false for a wrong or missing customer name", () => {
    expect(
      isRetainedLivePurchaseOrder({
        id: RETAINED_LIVE_PURCHASE_ID,
        customer: { name: "Adhil Ahmmed" },
        payment: { provider: "razorpay" },
      }),
    ).toBe(false);

    expect(
      isRetainedLivePurchaseOrder({
        id: RETAINED_LIVE_PURCHASE_ID,
        customer: {},
        payment: { provider: "razorpay" },
      }),
    ).toBe(false);
  });
});
