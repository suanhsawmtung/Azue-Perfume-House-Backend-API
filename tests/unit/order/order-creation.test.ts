import { IdempotencyScope, IdempotencyStatus, OrderPaymentStatus, OrderSource, OrderStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    idempotencyKey: { findUnique: jest.fn() },
    order: { findFirst: jest.fn() },
  },
}));
jest.mock("../../../src/services/user/user.helpers", () => ({ findUserById: jest.fn() }));

import { prisma } from "../../../src/lib/prisma";
import { hashIdempotencyPayload } from "../../../src/services/idempotency/idempotency.service";
import { OrderService } from "../../../src/services/order/order.service";
import { findUserById } from "../../../src/services/user/user.helpers";

const key = "650e8400-e29b-41d4-a716-446655440000";
const items = [
  { productVariantId: 4, quantity: 1 },
  { productVariantId: 4, quantity: 2 },
];
const requestPayload = {
  customerName: "Customer",
  customerPhone: "0912345678",
  customerAddress: "Address",
  customerNotes: null,
  items: [{ productVariantId: 4, quantity: 3 }],
};
const order = {
  id: 31,
  code: "AZUE31",
  userId: 9,
  totalPrice: 75,
  status: OrderStatus.PENDING,
  source: OrderSource.CUSTOMER,
  paymentStatus: OrderPaymentStatus.UNPAID,
  orderItems: [{ productVariantId: 4, quantity: 3, price: 25 }],
};

const createTx = () => ({
  idempotencyKey: {
    findUnique: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ id: 88 }),
    update: jest.fn().mockResolvedValue({ id: 88, status: IdempotencyStatus.COMPLETED }),
  },
  productVariant: {
    findMany: jest.fn().mockResolvedValue([{ id: 4, price: 30, discount: 25, isActive: true, deletedAt: null }]),
  },
  order: { create: jest.fn().mockResolvedValue(order) },
  reservation: { create: jest.fn().mockResolvedValue({ id: 55 }) },
  $queryRaw: jest.fn().mockResolvedValue([{
    id: 31,
    status: OrderStatus.PENDING,
    source: OrderSource.CUSTOMER,
    totalPrice: 75,
    userId: 9,
    updatedAt: new Date(),
  }]),
  $executeRaw: jest.fn().mockResolvedValue(1),
});

describe("customer order creation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (findUserById as jest.Mock).mockResolvedValue({ id: 9 });
  });

  it("aggregates duplicate variants, uses trusted pricing, and persists the deadline atomically", async () => {
    const tx = createTx();
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    await new OrderService().placeOrder({
      customerName: "Customer",
      customerPhone: "0912345678",
      customerAddress: "Address",
      items,
      userId: 9,
      idempotencyKey: key,
    });

    expect(tx.order.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        totalPrice: 75,
        paymentSubmissionDeadline: expect.any(Date),
        orderItems: { create: [{ productVariantId: 4, quantity: 3, price: 25 }] },
      }),
    }));
    expect(tx.reservation.create).toHaveBeenCalledWith({
      data: { orderId: 31, productVariantId: 4, quantity: 3, status: "ACTIVE" },
    });
    expect(tx.idempotencyKey.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        key,
        scope: IdempotencyScope.ORDER_CREATE,
        requestHash: hashIdempotencyPayload(requestPayload),
      }),
    }));
  });

  it("returns the original order for the same key and payload", async () => {
    const tx = createTx();
    tx.idempotencyKey.findUnique.mockResolvedValue({
      userId: 9,
      requestHash: hashIdempotencyPayload(requestPayload),
      status: IdempotencyStatus.COMPLETED,
      resourceId: order.id,
    });
    (prisma.order.findFirst as jest.Mock).mockResolvedValue(order);
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    const result = await new OrderService().placeOrder({
      customerName: "Customer",
      customerPhone: "0912345678",
      customerAddress: "Address",
      items,
      userId: 9,
      idempotencyKey: key,
    });

    expect(result.data).toBe(order);
    expect(tx.order.create).not.toHaveBeenCalled();
    expect(tx.reservation.create).not.toHaveBeenCalled();
  });

  it("rejects reuse of a key with a different logical payload", async () => {
    const tx = createTx();
    const existing = {
      userId: 9,
      requestHash: hashIdempotencyPayload(requestPayload),
      status: IdempotencyStatus.COMPLETED,
      resourceId: order.id,
    };
    tx.idempotencyKey.findUnique.mockResolvedValue(existing);
    (prisma.idempotencyKey.findUnique as jest.Mock).mockResolvedValue(existing);
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    await expect(new OrderService().placeOrder({
      customerName: "Customer",
      customerPhone: "0912345678",
      customerAddress: "Address",
      items: [{ productVariantId: 4, quantity: 4 }],
      userId: 9,
      idempotencyKey: key,
    })).rejects.toMatchObject({ status: 409 });
  });
});
