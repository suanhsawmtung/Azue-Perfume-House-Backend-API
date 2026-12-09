import { OrderSource, OrderStatus, ReservationStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));
jest.mock("../../../src/services/order/order.helpers", () => ({
  findOrderRecordByCode: jest.fn(),
  findOrderRecordWithItemsByCode: jest.fn(),
}));
jest.mock("../../../src/services/user/user.helpers", () => ({
  findUserById: jest.fn(),
  recalculateUserPoints: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import {
  findOrderRecordByCode,
  findOrderRecordWithItemsByCode,
} from "../../../src/services/order/order.helpers";
import { OrderService } from "../../../src/services/order/order.service";
import { AdminOrderService } from "../../../src/services/order/admin.service";

const originalOrder = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  code: "AZUE-7",
  userId: 2,
  source: OrderSource.ADMIN,
  status: OrderStatus.PENDING,
  totalPrice: 10,
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
  deletedAt: null,
  customerName: null,
  customerPhone: null,
  customerAddress: null,
  customerNotes: null,
  orderItems: [{ id: 3, orderId: 7, productVariantId: 4, quantity: 1, price: 10 }],
  ...overrides,
});

const lockedOrder = (status = OrderStatus.PENDING) => [{
  id: 7,
  status,
  source: OrderSource.ADMIN,
  totalPrice: 10,
  userId: 2,
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
}];

describe("order inventory lifecycle integration", () => {
  beforeEach(() => jest.clearAllMocks());

  it("customer cancellation releases active reservations once", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(originalOrder({ source: OrderSource.CUSTOMER }));
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ ...lockedOrder()[0], source: OrderSource.CUSTOMER }])
        .mockResolvedValueOnce([{ ...lockedOrder()[0], source: OrderSource.CUSTOMER }])
        .mockResolvedValueOnce([{ id: 12, productVariantId: 4, quantity: 1 }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      order: { update: jest.fn().mockResolvedValue({ id: 7, status: OrderStatus.CANCELLED }) },
      reservation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    await new OrderService().cancelMyOrder("AZUE-7", { cancelledReason: "Customer request" });

    expect(tx.reservation.updateMany).toHaveBeenCalledWith({
      where: { id: 12, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.RELEASED },
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it.each([
    [OrderStatus.REJECTED, { rejectedReason: "Unavailable" }],
    [OrderStatus.CANCELLED, { cancelledReason: "Admin request" }],
  ])("Admin transition to %s releases active reservations", async (status, reason) => {
    (findOrderRecordWithItemsByCode as jest.Mock).mockResolvedValue(originalOrder());
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce(lockedOrder())
        .mockResolvedValueOnce(lockedOrder(status))
        .mockResolvedValueOnce([{ id: 12, productVariantId: 4, quantity: 1 }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      order: { update: jest.fn().mockResolvedValue({ id: 7, status }) },
      reservation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    await new AdminOrderService().updateOrder("AZUE-7", { status, ...reason } as any);

    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 },
      data: expect.objectContaining({ status }),
    }));
    expect(tx.reservation.updateMany).toHaveBeenCalledWith({
      where: { id: 12, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.RELEASED },
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("DONE consumes active reservations and creates a SALE inventory record", async () => {
    (findOrderRecordWithItemsByCode as jest.Mock).mockResolvedValue(originalOrder({ status: OrderStatus.DELIVERED }));
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce(lockedOrder(OrderStatus.DELIVERED))
        .mockResolvedValueOnce(lockedOrder(OrderStatus.DONE))
        .mockResolvedValueOnce([{ id: 12, productVariantId: 4, quantity: 1 }])
        .mockResolvedValueOnce([{ stock: 5, totalCost: 50 }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      order: { update: jest.fn().mockResolvedValue({ id: 7, status: OrderStatus.DONE }) },
      reservation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      inventory: { create: jest.fn().mockResolvedValue({ id: 55 }) },
    };
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    await new AdminOrderService().updateOrder("AZUE-7", { status: OrderStatus.DONE });

    expect(tx.reservation.updateMany).toHaveBeenCalledWith({
      where: { id: 12, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.CONSUMED },
    });
    expect(tx.inventory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: "SALE", productVariantId: 4, quantity: 1 }),
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("order item replacement releases old history and writes new reservations at backend prices", async () => {
    (findOrderRecordWithItemsByCode as jest.Mock).mockResolvedValue(originalOrder());
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce(lockedOrder())
        .mockResolvedValueOnce(lockedOrder())
        .mockResolvedValueOnce([{ id: 12, productVariantId: 4, quantity: 1 }])
        .mockResolvedValueOnce(lockedOrder()),
      $executeRaw: jest.fn().mockResolvedValue(1),
      productVariant: { findMany: jest.fn().mockResolvedValue([{ id: 9, price: 30, discount: 25, isActive: true, deletedAt: null }]) },
      order: { update: jest.fn().mockResolvedValue({ id: 7, status: OrderStatus.PENDING }) },
      orderItem: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      reservation: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 13 }),
      },
    };
    (prisma.$transaction as jest.Mock).mockImplementation((callback) => callback(tx));

    await new AdminOrderService().updateOrder("AZUE-7", {
      items: [{ itemId: 9, quantity: 2, price: 0 }],
    });

    expect(tx.reservation.updateMany).toHaveBeenCalledWith({
      where: { id: 12, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.RELEASED },
    });
    expect(tx.reservation.create).toHaveBeenCalledWith({
      data: { orderId: 7, productVariantId: 9, quantity: 2, status: ReservationStatus.ACTIVE },
    });
    expect(tx.orderItem.createMany).toHaveBeenCalledWith({
      data: [{ orderId: 7, productVariantId: 9, quantity: 2, price: 25 }],
    });
    expect(tx.reservation.deleteMany).toBeUndefined();
  });
});
