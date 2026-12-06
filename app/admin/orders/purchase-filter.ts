/**
 * Approved genuine LIVE Razorpay customer purchase displayed on `/admin/orders`
 * while preserving all historical/test order records untouched in MongoDB.
 */
export const RETAINED_LIVE_PURCHASE_ID = "6b155dbf351be288f8780996";

export function isRetainedLivePurchaseOrder(order: {
  id: string;
  customer?: { name?: string };
  payment?: { provider?: string };
}): boolean {
  return (
    order.id === RETAINED_LIVE_PURCHASE_ID &&
    order.customer?.name?.trim().toLowerCase() === "fasil" &&
    order.payment?.provider?.trim().toLowerCase() === "razorpay"
  );
}
