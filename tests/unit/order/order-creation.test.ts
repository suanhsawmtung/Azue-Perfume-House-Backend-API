import { IdempotencyScope, IdempotencyStatus, OrderPaymentStatus, OrderSource, OrderStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    idempotencyKey: { findUnique: jest.fn() },
    order: { findFirst: jest.fn() },
  },
}));
jest.mock("../../../src/services/user/user.helpers", () => ({ findUserById: jest.fn() }));
jest.mock("../../../src/jobs/order-expiration.queue", () => ({
  enqueueOrderExpiration: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { enqueueOrderExpiration } from "../../../src/jobs/order-expiration.queue";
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

  it("enqueues exactly one expiration job after committing a customer order with a deadline", async () => {
    const tx = createTx();
    const deadline = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const createdOrder = { ...order, paymentSubmissionDeadline: deadline };
    tx.order.create.mockResolvedValue(createdOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    await new OrderService().placeOrder({
      customerName: "Customer",
      customerPhone: "0912345678",
      customerAddress: "Address",
      items,
      userId: 9,
      idempotencyKey: key,
    });

    expect(enqueueOrderExpiration).toHaveBeenCalledTimes(1);
    expect(enqueueOrderExpiration).toHaveBeenCalledWith(createdOrder);
  });

  it("returns the original order for the same key and payload", async () => {
    const tx = createTx();
    const deadline = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const originalOrder = { ...order, paymentSubmissionDeadline: deadline };
    tx.idempotencyKey.findUnique.mockResolvedValue({
      userId: 9,
      requestHash: hashIdempotencyPayload(requestPayload),
      status: IdempotencyStatus.COMPLETED,
      resourceId: order.id,
    });
    (prisma.order.findFirst as jest.Mock).mockResolvedValue(originalOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    const result = await new OrderService().placeOrder({
      customerName: "Customer",
      customerPhone: "0912345678",
      customerAddress: "Address",
      items,
      userId: 9,
      idempotencyKey: key,
    });

    expect(result.data).toBe(originalOrder);
    expect(tx.order.create).not.toHaveBeenCalled();
    expect(tx.reservation.create).not.toHaveBeenCalled();

    // Replay re-attempts enqueue with the original order; the deterministic
    // jobId (expire-order-<orderId>) dedupes at the queue level, so no
    // duplicate delayed job is created.
    expect(enqueueOrderExpiration).toHaveBeenCalledTimes(1);
    expect(enqueueOrderExpiration).toHaveBeenCalledWith(originalOrder);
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

  it("does not enqueue when the order transaction rejects", async () => {
    const txError = new Error("transaction failed");
    (prisma.$transaction as jest.Mock).mockRejectedValue(txError);
    (prisma.idempotencyKey.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(new OrderService().placeOrder({
      customerName: "Customer",
      customerPhone: "0912345678",
      customerAddress: "Address",
      items,
      userId: 9,
      idempotencyKey: key,
    })).rejects.toBe(txError);

    expect(enqueueOrderExpiration).not.toHaveBeenCalled();
  });

  it("enqueues only after the $transaction promise resolves successfully", async () => {
    const deadline = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const createdOrder = { ...order, paymentSubmissionDeadline: deadline };

    let resolveTransaction!: (value: unknown) => void;
    const transactionPromise = new Promise((resolve) => {
      resolveTransaction = resolve;
    });
    (prisma.$transaction as jest.Mock).mockReturnValue(transactionPromise);

    const placePromise = new OrderService().placeOrder({
      customerName: "Customer",
      customerPhone: "0912345678",
      customerAddress: "Address",
      items,
      userId: 9,
      idempotencyKey: key,
    });

    // Drain pending microtasks: placeOrder must be parked on the unresolved
    // transaction and must not have enqueued yet.
    await new Promise((resolve) => setImmediate(resolve));
    expect(enqueueOrderExpiration).not.toHaveBeenCalled();

    resolveTransaction(createdOrder);
    const result = await placePromise;

    expect(result.data).toBe(createdOrder);
    expect(enqueueOrderExpiration).toHaveBeenCalledTimes(1);
    expect(enqueueOrderExpiration).toHaveBeenCalledWith(createdOrder);

    const transactionOrder = (prisma.$transaction as jest.Mock).mock
      .invocationCallOrder[0];
    const enqueueOrder = (enqueueOrderExpiration as jest.Mock).mock
      .invocationCallOrder[0];
    expect(transactionOrder).toBeLessThan(enqueueOrder);
  });
});
