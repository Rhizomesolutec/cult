import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hmac = (secret: string, msg: string) =>
  createHmac("sha256", secret).update(msg).digest("hex");

type Obj = Record<string, unknown>;

type FakeOrder = {
  _id: string;
  orderNumber: string;
  sessionId: string;
  customer: { name: string; email: string; phone: string; address: string; city: string; pincode: string };
  items: { productId: string; name: string; image: string; unitPrice: number; quantity: number }[];
  subtotal: number;
  deliveryCharge: number;
  currency: string;
  status: "pending_payment" | "paid" | "failed" | "cancelled";
  fulfillmentStatus: string;
  payment: {
    provider: string;
    demoRef: string;
    gatewayPaymentId?: string;
    paidAt?: Date;
    verifiedAt?: Date;
    lastStatusCode?: string;
    lastStatusMessage?: string;
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    razorpayAmount?: number;
    razorpayOrderHistory?: { razorpayOrderId: string; amount: number; currency: string; createdAt?: Date }[];
    razorpayCreateLockToken?: string;
    razorpayCreateLockExpiresAt?: Date | null;
    stockDeducted?: boolean;
    refundRequired?: boolean;
  };
  save?: () => Promise<void>;
};

const {
  getCartSessionId,
  rzpOrdersCreate,
  rzpPaymentsFetch,
  orderModel,
  productModel,
  cartModel,
  notifyOrderPaid,
} = vi.hoisted(() => ({
  getCartSessionId: vi.fn(),
  rzpOrdersCreate: vi.fn(),
  rzpPaymentsFetch: vi.fn(),
  orderModel: {
    findById: vi.fn(),
    findOne: vi.fn(),
    find: vi.fn(),
    findOneAndUpdate: vi.fn(),
    updateOne: vi.fn(),
  },
  productModel: {
    findById: vi.fn(),
    updateOne: vi.fn(),
  },
  cartModel: {
    findOneAndUpdate: vi.fn(),
  },
  notifyOrderPaid: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  connectDB: vi.fn(async () => ({
    startSession: async () => ({
      withTransaction: async (fn: () => Promise<void>) => fn(),
      endSession: async () => undefined,
    }),
  })),
}));
vi.mock("@/lib/commerce", () => ({
  getCartSessionId: () => getCartSessionId(),
}));
vi.mock("razorpay", () => ({
  default: class {
    orders = { create: rzpOrdersCreate, fetchPayments: vi.fn() };
    payments = { fetch: rzpPaymentsFetch };
  },
}));
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
vi.mock("@/lib/models/Product", () => ({ Product: productModel }));
vi.mock("@/lib/models/Cart", () => ({ Cart: cartModel }));
vi.mock("@/lib/models/RazorpayDuplicatePayment", () => ({
  RazorpayDuplicatePayment: { updateOne: vi.fn(), findOne: vi.fn() },
}));
vi.mock("@/lib/email/order-notifications", () => ({ notifyOrderPaid }));

function getPath(obj: Obj, path: string): unknown {
  return path.split(".").reduce<unknown>((cur, k) => (cur as Obj | undefined)?.[k], obj);
}

function setPath(obj: Obj, path: string, value: unknown) {
  const parts = path.split(".");
  let cur = obj;
  for (const k of parts.slice(0, -1)) {
    if (cur[k] == null || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k] as Obj;
  }
  cur[parts[parts.length - 1]] = value;
}

function matchCondition(val: unknown, cond: unknown): boolean {
  if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
    const c = cond as Obj;
    if ("$exists" in c) return c.$exists ? val !== undefined : val === undefined;
    if ("$in" in c) return Array.isArray(c.$in) && c.$in.includes(val);
    if ("$ne" in c) return val !== c.$ne;
    if ("$gte" in c) return typeof val === "number" && val >= (c.$gte as number);
    if ("$lte" in c) {
      if (val == null) return false;
      const lhs = val instanceof Date ? val.getTime() : Number(val);
      const rhs = c.$lte instanceof Date ? c.$lte.getTime() : Number(c.$lte);
      return lhs <= rhs;
    }
  }
  return val === cond;
}

function matchFilter(doc: Obj, filter: Obj): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    if (k === "$or" && Array.isArray(cond)) {
      return cond.some((sub) => matchFilter(doc, sub as Obj));
    }
    return matchCondition(getPath(doc, k), cond);
  });
}

function installStore(initialOrder: FakeOrder, initialStock = 5) {
  const order = structuredClone(initialOrder);
  const product = { _id: "65f000000000000000000099", stock: initialStock };
  const cart = {
    sessionId: order.sessionId,
    items: [{ productId: product._id, quantity: 2 }],
  };

  const attachSave = (copy: FakeOrder) => {
    copy.save = async () => {
      Object.assign(order, structuredClone({ ...copy, save: undefined }));
    };
    return copy;
  };

  orderModel.findById.mockImplementation(async (id: string) =>
    String(id) === order._id ? attachSave(structuredClone(order)) : null,
  );
  orderModel.findOneAndUpdate.mockImplementation(async (filter: Obj, update: Obj) => {
    if (!matchFilter(order as unknown as Obj, filter)) return null;
    for (const [k, v] of Object.entries((update.$set ?? {}) as Obj)) {
      setPath(order as unknown as Obj, k, structuredClone(v));
    }
    return attachSave(structuredClone(order));
  });
  orderModel.updateOne.mockImplementation(async (filter: Obj, update: Obj) => {
    if (!matchFilter(order as unknown as Obj, filter)) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    for (const [k, v] of Object.entries((update.$set ?? {}) as Obj)) {
      setPath(order as unknown as Obj, k, structuredClone(v));
    }
    return { matchedCount: 1, modifiedCount: 1 };
  });
  productModel.updateOne.mockImplementation(async (filter: Obj, update: Obj) => {
    if (!matchFilter(product as unknown as Obj, filter)) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    for (const [k, v] of Object.entries((update.$inc ?? {}) as Obj)) {
      const prev = (getPath(product as unknown as Obj, k) as number) ?? 0;
      setPath(product as unknown as Obj, k, prev + (v as number));
    }
    return { matchedCount: 1, modifiedCount: 1 };
  });
  cartModel.findOneAndUpdate.mockImplementation(async (filter: Obj, update: Obj) => {
    if (filter.sessionId !== cart.sessionId) return null;
    if (update.$set && "items" in (update.$set as Obj)) {
      cart.items = structuredClone((update.$set as Obj).items as typeof cart.items);
    }
    return structuredClone(cart);
  });

  return { order, product, cart };
}

const ORDER_ID = "65f000000000000000000301";

function makeOrder(over: Partial<FakeOrder> = {}): FakeOrder {
  return {
    _id: ORDER_ID,
    orderNumber: "CS-CHK-001",
    sessionId: "sess_chk",
    customer: {
      name: "Kiran",
      email: "kiran@example.com",
      phone: "9876543210",
      address: "12 MG Road",
      city: "Kochi",
      pincode: "682001",
    },
    items: [
      {
        productId: "65f000000000000000000099",
        name: "Vintage Notebook",
        image: "/book.webp",
        unitPrice: 55,
        quantity: 2,
      },
    ],
    subtotal: 110,
    deliveryCharge: 50, // Total ₹160 = 16000 paise
    currency: "INR",
    status: "pending_payment",
    fulfillmentStatus: "awaiting_payment",
    payment: {
      provider: "razorpay",
      demoRef: "",
      razorpayOrderId: "",
      razorpayPaymentId: "",
      razorpayAmount: 0,
      razorpayOrderHistory: [],
      razorpayCreateLockToken: "",
      razorpayCreateLockExpiresAt: null,
    },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED = "true";
  process.env.RAZORPAY_KEY_ID = "rzp_test_checkout";
  process.env.RAZORPAY_KEY_SECRET = "chk_secret";
  delete process.env.RAZORPAY_ALLOW_LIVE;
  getCartSessionId.mockResolvedValue("sess_chk");
  notifyOrderPaid.mockResolvedValue(undefined);
});

describe("customer Razorpay checkout flow", () => {
  it("calculates server-side amount in paise and ignores client-manipulated amounts", async () => {
    const { order, cart } = installStore(makeOrder());
    rzpOrdersCreate.mockResolvedValue({ id: "order_SRV_160" });

    const { POST } = await import("@/app/api/payments/razorpay/create-order/route");
    const res = await POST(
      new Request("http://localhost/api/payments/razorpay/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Client tries to tamper with amount/total — server must ignore it.
        body: JSON.stringify({ orderId: ORDER_ID, amount: 100, total: 1 }),
      }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      keyId: "rzp_test_checkout",
      razorpayOrderId: "order_SRV_160",
      amount: 16000, // ₹110 subtotal + ₹50 delivery
      currency: "INR",
    });
    expect(JSON.stringify(body)).not.toContain("chk_secret");
    expect(rzpOrdersCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 16000, currency: "INR" }),
    );
    expect(order.payment.razorpayOrderId).toBe("order_SRV_160");
    // Cart must NOT be cleared before payment verification.
    expect(cart.items).toHaveLength(1);
  });

  it("verifies valid signature + captured payment, deducts stock once, clears cart, and confirms order", async () => {
    const { order, product, cart } = installStore(
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_OK_1",
          razorpayAmount: 16000,
          razorpayOrderHistory: [
            { razorpayOrderId: "order_OK_1", amount: 16000, currency: "INR", createdAt: new Date() },
          ],
        },
      }),
      5,
    );
    const sig = hmac("chk_secret", "order_OK_1|pay_OK_1");
    rzpPaymentsFetch.mockResolvedValue({
      id: "pay_OK_1",
      order_id: "order_OK_1",
      amount: 16000,
      currency: "INR",
      status: "captured",
    });

    const { POST } = await import("@/app/api/payments/razorpay/verify/route");
    const req = () =>
      new Request("http://localhost/api/payments/razorpay/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: ORDER_ID,
          razorpay_order_id: "order_OK_1",
          razorpay_payment_id: "pay_OK_1",
          razorpay_signature: sig,
        }),
      });

    const res = await POST(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      verified: true,
      alreadyPaid: false,
      orderId: ORDER_ID,
      fulfillmentStatus: "confirmed",
      refundRequired: false,
    });
    expect(order.status).toBe("paid");
    expect(order.fulfillmentStatus).toBe("confirmed");
    expect(product.stock).toBe(3); // 5 - 2
    expect(cart.items).toEqual([]); // cleared only after verified fulfilment
    expect(notifyOrderPaid).toHaveBeenCalledTimes(1);

    // Duplicate callback with same payment ID is idempotent.
    const dup = await POST(req());
    expect(dup.status).toBe(200);
    expect(await dup.json()).toMatchObject({ verified: true, alreadyPaid: true });
    expect(product.stock).toBe(3);
    expect(notifyOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid signature, wrong order ID, wrong amount, wrong currency, and uncaptured payment without clearing cart", async () => {
    const { order, product, cart } = installStore(
      makeOrder({
        payment: {
          provider: "razorpay",
          demoRef: "",
          razorpayOrderId: "order_REAL",
          razorpayAmount: 16000,
        },
      }),
      5,
    );
    const { POST } = await import("@/app/api/payments/razorpay/verify/route");
    const callVerify = (payload: Obj) =>
      POST(
        new Request("http://localhost/api/payments/razorpay/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ orderId: ORDER_ID, ...payload }),
        }),
      );

    // Invalid signature
    const badSig = await callVerify({
      razorpay_order_id: "order_REAL",
      razorpay_payment_id: "pay_1",
      razorpay_signature: "forged_signature",
    });
    expect(badSig.status).toBe(400);

    // Wrong Razorpay order ID
    const badOrder = await callVerify({
      razorpay_order_id: "order_WRONG",
      razorpay_payment_id: "pay_1",
      razorpay_signature: hmac("chk_secret", "order_WRONG|pay_1"),
    });
    expect(badOrder.status).toBe(400);

    const validSig = hmac("chk_secret", "order_REAL|pay_1");

    // Wrong amount from Razorpay API
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_1",
      order_id: "order_REAL",
      amount: 100,
      currency: "INR",
      status: "captured",
    });
    expect(
      (
        await callVerify({
          razorpay_order_id: "order_REAL",
          razorpay_payment_id: "pay_1",
          razorpay_signature: validSig,
        })
      ).status,
    ).toBe(400);

    // Wrong currency from Razorpay API
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_1",
      order_id: "order_REAL",
      amount: 16000,
      currency: "USD",
      status: "captured",
    });
    expect(
      (
        await callVerify({
          razorpay_order_id: "order_REAL",
          razorpay_payment_id: "pay_1",
          razorpay_signature: validSig,
        })
      ).status,
    ).toBe(400);

    // Authorized (not captured) returns 202 pending
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_1",
      order_id: "order_REAL",
      amount: 16000,
      currency: "INR",
      status: "authorized",
    });
    expect(
      (
        await callVerify({
          razorpay_order_id: "order_REAL",
          razorpay_payment_id: "pay_1",
          razorpay_signature: validSig,
        })
      ).status,
    ).toBe(202);

    // Failed payment status returns 400
    rzpPaymentsFetch.mockResolvedValueOnce({
      id: "pay_1",
      order_id: "order_REAL",
      amount: 16000,
      currency: "INR",
      status: "failed",
    });
    expect(
      (
        await callVerify({
          razorpay_order_id: "order_REAL",
          razorpay_payment_id: "pay_1",
          razorpay_signature: validSig,
        })
      ).status,
    ).toBe(400);

    expect(order.status).toBe("pending_payment");
    expect(product.stock).toBe(5);
    expect(cart.items).toHaveLength(1);
    expect(notifyOrderPaid).not.toHaveBeenCalled();
  });

  it("blocks customer payment APIs with 403 when RAZORPAY_CUSTOMER_PAYMENTS_ENABLED is false", async () => {
    process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED = "false";
    installStore(makeOrder());

    const createRoute = await import("@/app/api/payments/razorpay/create-order/route");
    const verifyRoute = await import("@/app/api/payments/razorpay/verify/route");
    const statusRoute = await import("@/app/api/payments/razorpay/status/route");

    const mk = () =>
      new Request("http://localhost/api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: ORDER_ID }),
      });

    expect((await createRoute.POST(mk())).status).toBe(403);
    expect((await verifyRoute.POST(mk())).status).toBe(403);
    expect((await statusRoute.POST(mk())).status).toBe(403);
    expect(rzpOrdersCreate).not.toHaveBeenCalled();
    expect(rzpPaymentsFetch).not.toHaveBeenCalled();
  });

  it("rejects a pending NTT DATA order with HTTP 409 and never creates a Razorpay order", async () => {
    installStore(
      makeOrder({
        status: "pending_payment",
        payment: {
          provider: "nttdata",
          demoRef: "",
          razorpayOrderId: "",
          razorpayPaymentId: "",
          razorpayAmount: 0,
        },
      }),
    );

    const { POST } = await import("@/app/api/payments/razorpay/create-order/route");
    const res = await POST(
      new Request("http://localhost/api/payments/razorpay/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: ORDER_ID }),
      }),
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBeTruthy();
    expect(rzpOrdersCreate).not.toHaveBeenCalled();
  });
});

describe("WhatsApp purchase redirect removal & support preservation", () => {
  it("checkout page has no WhatsApp purchase redirect and never clears cart client-side", () => {
    const checkoutSrc = readFileSync("app/checkout/page.tsx", "utf8");
    expect(checkoutSrc).not.toMatch(/whatsapp|wa\.me|buildCheckoutWhatsAppMessage/i);
    expect(checkoutSrc).not.toMatch(/method:\s*["']DELETE["']/);
    expect(checkoutSrc).toContain("/api/payments/razorpay/create-order");
    expect(checkoutSrc).toContain("/api/payments/razorpay/verify");
  });

  it("WhatsApp support float and contact page remain intact", () => {
    const floatSrc = readFileSync("app/components/WhatsAppFloat.tsx", "utf8");
    const contactSrc = readFileSync("app/contact/page.tsx", "utf8");
    const configSrc = readFileSync("app/config/whatsapp.ts", "utf8");
    expect(floatSrc).toContain("whatsAppUrl");
    expect(contactSrc).toContain("whatsAppUrl");
    expect(configSrc).not.toContain("buildCheckoutWhatsAppMessage");
  });
});
