import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Obj = Record<string, unknown>;

const {
  connectDB,
  getCartDTO,
  getOrCreateCartSessionId,
  createOrderNumber,
  orderModel,
  productModel,
} = vi.hoisted(() => ({
  connectDB: vi.fn(),
  getCartDTO: vi.fn(),
  getOrCreateCartSessionId: vi.fn(),
  createOrderNumber: vi.fn(),
  orderModel: {
    findOne: vi.fn(),
    create: vi.fn(),
  },
  productModel: {
    findById: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({
  connectDB: () => connectDB(),
}));
vi.mock("@/lib/cart-service", () => ({
  getCartDTO: (sessionId: string) => getCartDTO(sessionId),
}));
vi.mock("@/lib/commerce", () => ({
  getOrCreateCartSessionId: () => getOrCreateCartSessionId(),
  createOrderNumber: () => createOrderNumber(),
}));
vi.mock("@/lib/models/Order", () => ({ Order: orderModel }));
vi.mock("@/lib/models/Product", () => ({ Product: productModel }));

const PRODUCT_ID = "65f000000000000000000099";
const SESSION_ID = "sess_checkout_test_1";
const ORIGINAL_FLAG = process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED;

function getPath(obj: Obj, path: string): unknown {
  return path.split(".").reduce<unknown>((cur, key) => {
    if (cur && typeof cur === "object") {
      return (cur as Obj)[key];
    }
    return undefined;
  }, obj);
}

function matchesQuery(doc: Obj, query: Obj): boolean {
  return Object.entries(query).every(([key, cond]) => {
    const val = getPath(doc, key);
    if (
      cond &&
      typeof cond === "object" &&
      !(cond instanceof Date) &&
      !Array.isArray(cond)
    ) {
      const c = cond as Obj;
      if ("$gte" in c) {
        const lhs = val instanceof Date ? val.getTime() : Number(val);
        const rhs = c.$gte instanceof Date ? c.$gte.getTime() : Number(c.$gte);
        return lhs >= rhs;
      }
    }
    return val === cond;
  });
}

function bindOrderCollection(existingOrders: Obj[]) {
  orderModel.findOne.mockImplementation((query: Obj) => ({
    sort: vi.fn(async () => {
      const matches = existingOrders
        .filter((doc) => matchesQuery(doc, query))
        .sort(
          (a, b) =>
            (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime(),
        );
      return matches[0] ?? null;
    }),
  }));

  orderModel.create.mockImplementation(async (doc: Obj) => ({
    _id: "65f000000000000000000999",
    ...doc,
  }));
}

function makePendingOrder(overrides: Obj = {}) {
  return {
    _id: "65f000000000000000000801",
    orderNumber: "CS-EXISTING-001",
    sessionId: SESSION_ID,
    customer: {
      name: "Old Name",
      email: "old@example.com",
      phone: "",
      address: "",
      city: "",
      pincode: "",
    },
    items: [
      {
        productId: PRODUCT_ID,
        name: "Book",
        image: "/book.png",
        unitPrice: 55,
        quantity: 2,
      },
    ],
    subtotal: 110,
    deliveryCharge: 50,
    currency: "INR",
    status: "pending_payment",
    fulfillmentStatus: "awaiting_payment",
    createdAt: new Date(),
    payment: { provider: "razorpay" },
    save: vi.fn(async () => undefined),
    ...overrides,
  };
}

async function postCheckout(body: Obj = { name: "Nila", email: "nila@example.com" }) {
  const { POST } = await import("@/app/api/checkout/route");
  return POST(
    new Request("http://localhost/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED = "true";
  connectDB.mockResolvedValue(undefined);
  getOrCreateCartSessionId.mockResolvedValue(SESSION_ID);
  createOrderNumber.mockReturnValue("CS-NEW-001");
  getCartDTO.mockResolvedValue({
    items: [
      {
        productId: PRODUCT_ID,
        name: "Book",
        image: "/book.png",
        price: 55,
        quantity: 2,
      },
    ],
    subtotal: 110,
    deliveryCharge: 50,
    currency: "INR",
  });
  productModel.findById.mockResolvedValue({
    _id: PRODUCT_ID,
    active: true,
    stock: 5,
  });
});

afterEach(() => {
  if (ORIGINAL_FLAG === undefined) {
    delete process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED;
  } else {
    process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED = ORIGINAL_FLAG;
  }
});

describe("POST /api/checkout — feature flag and provider-scoped pending order reuse", () => {
  it("returns HTTP 403 when RAZORPAY_CUSTOMER_PAYMENTS_ENABLED is disabled without creating/modifying orders or touching the cart", async () => {
    for (const val of [undefined, "", "false", "1"]) {
      vi.clearAllMocks();
      if (val === undefined) {
        delete process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED;
      } else {
        process.env.RAZORPAY_CUSTOMER_PAYMENTS_ENABLED = val;
      }

      const res = await postCheckout();
      expect(res.status, `flag=${String(val)}`).toBe(403);
      expect(connectDB).not.toHaveBeenCalled();
      expect(getOrCreateCartSessionId).not.toHaveBeenCalled();
      expect(getCartDTO).not.toHaveBeenCalled();
      expect(orderModel.findOne).not.toHaveBeenCalled();
      expect(orderModel.create).not.toHaveBeenCalled();
    }
  });

  it("reuses a matching pending Razorpay order within the 30-minute window", async () => {
    const existingRazorpay = makePendingOrder({
      payment: { provider: "razorpay" },
    });
    bindOrderCollection([existingRazorpay]);

    const res = await postCheckout({
      name: "Nila",
      email: "nila@example.com",
      phone: "9876543210",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.order).toMatchObject({
      id: existingRazorpay._id,
      orderNumber: existingRazorpay.orderNumber,
      reused: true,
    });
    expect(orderModel.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        status: "pending_payment",
        fulfillmentStatus: "awaiting_payment",
        "payment.provider": "razorpay",
      }),
    );
    expect(existingRazorpay.save).toHaveBeenCalledTimes(1);
    expect(orderModel.create).not.toHaveBeenCalled();
  });

  it("does NOT reuse a matching pending NTT DATA order and creates a new Razorpay order instead", async () => {
    const existingNtt = makePendingOrder({
      _id: "65f000000000000000000802",
      orderNumber: "CS-NTT-001",
      payment: { provider: "nttdata" },
    });
    bindOrderCollection([existingNtt]);

    const res = await postCheckout();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.order.id).toBe("65f000000000000000000999");
    expect(body.order.reused).toBeUndefined();
    expect(existingNtt.save).not.toHaveBeenCalled();
    expect(orderModel.create).toHaveBeenCalledTimes(1);
    expect(orderModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        payment: expect.objectContaining({ provider: "razorpay" }),
      }),
    );
  });

  it("does NOT reuse a matching legacy order with a missing or different payment provider", async () => {
    const legacyCases = [
      { label: "missing payment object", payment: undefined },
      { label: "empty provider", payment: { provider: "" } },
      { label: "demo provider", payment: { provider: "demo" } },
    ];

    for (const c of legacyCases) {
      vi.clearAllMocks();
      const legacyOrder = makePendingOrder({
        _id: "65f000000000000000000803",
        orderNumber: "CS-LEGACY-001",
        payment: c.payment,
      });
      bindOrderCollection([legacyOrder]);

      const res = await postCheckout();

      expect(res.status, c.label).toBe(200);
      const body = await res.json();
      expect(body.order.id, c.label).toBe("65f000000000000000000999");
      expect(body.order.reused, c.label).toBeUndefined();
      expect(legacyOrder.save, c.label).not.toHaveBeenCalled();
      expect(orderModel.create, c.label).toHaveBeenCalledTimes(1);
    }
  });
});
