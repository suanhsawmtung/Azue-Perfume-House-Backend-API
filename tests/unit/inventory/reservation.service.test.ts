import { ReservationStatus } from "@prisma/client";
import {
  aggregateReservationRequests,
  assertStockAdjustmentAllowed,
  consumeActiveReservations,
  releaseActiveReservations,
  reserveOrderInventory,
} from "../../../src/services/inventory/reservation.service";

describe("reservation foundation", () => {
  it("aggregates duplicate variants and sorts IDs for a stable lock order", () => {
    expect(aggregateReservationRequests([
      { productVariantId: 8, quantity: 2 },
      { productVariantId: 3, quantity: 1 },
      { productVariantId: 8, quantity: 4 },
    ])).toEqual([
      { productVariantId: 3, quantity: 1 },
      { productVariantId: 8, quantity: 6 },
    ]);
  });

  it("aggregates quantities before applying the database quantity limit", () => {
    expect(() => aggregateReservationRequests([
      { productVariantId: 4, quantity: 20_000 },
      { productVariantId: 4, quantity: 12_768 },
    ])).toThrow("Aggregated reservation quantity exceeds the supported order item range.");
  });

  it("rejects invalid reservation quantities", () => {
    expect(() => aggregateReservationRequests([{ productVariantId: 1, quantity: 0 }])).toThrow();
    expect(() => aggregateReservationRequests([{ productVariantId: 1, quantity: 1.5 }])).toThrow();
  });

  it("does not decrement stock below reserved quantity", () => {
    expect(() => assertStockAdjustmentAllowed(10, 4, 6)).not.toThrow();
    expect(() => assertStockAdjustmentAllowed(10, 4, 7)).toThrow(
      "Stock cannot be reduced below reserved quantity.",
    );
  });

  it("only releases reservations that are still ACTIVE", async () => {
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: 11, status: "PENDING", source: "CUSTOMER", totalPrice: 10, userId: 2 }])
        .mockResolvedValueOnce([{ id: 21, productVariantId: 4, quantity: 2 }]),
      reservation: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      $executeRaw: jest.fn(),
    } as any;

    await expect(releaseActiveReservations(tx, 11)).resolves.toEqual({ released: 0 });
    expect(tx.reservation.updateMany).toHaveBeenCalledWith({
      where: { id: 21, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.RELEASED },
    });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("creates one aggregated reservation after a guarded atomic stock update", async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 12, status: "PENDING", source: "CUSTOMER", totalPrice: 10, userId: 2 }]),
      productVariant: { findMany: jest.fn().mockResolvedValue([{ id: 4 }]) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      reservation: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    } as any;

    await expect(reserveOrderInventory(tx, [
      { productVariantId: 4, quantity: 2 },
      { productVariantId: 4, quantity: 3 },
    ], 12)).resolves.toEqual([{ productVariantId: 4, quantity: 5 }]);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.reservation.create).toHaveBeenCalledWith({
      data: { orderId: 12, productVariantId: 4, quantity: 5, status: ReservationStatus.ACTIVE },
    });
  });

  it("allows only one concurrent checkout to reserve the last unit", async () => {
    let available = 1;
    const tx = {
      productVariant: { findMany: jest.fn().mockResolvedValue([{ id: 5 }]) },
      $executeRaw: jest.fn(async (_sql: TemplateStringsArray, quantity: number) => {
        if (available < quantity) return 0;
        available -= quantity;
        return 1;
      }),
      $queryRaw: jest.fn().mockResolvedValue([{ available: 0 }]),
      reservation: { create: jest.fn() },
    } as any;

    const results = await Promise.allSettled([
      reserveOrderInventory(tx, [{ productVariantId: 5, quantity: 1 }]),
      reserveOrderInventory(tx, [{ productVariantId: 5, quantity: 1 }]),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(available).toBe(0);
  });

  it("fails the transaction callback when a conditional reservation update finds insufficient stock", async () => {
    const tx = {
      productVariant: { findMany: jest.fn().mockResolvedValue([{ id: 4 }, { id: 9 }]) },
      $executeRaw: jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0),
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: 12, status: "PENDING", source: "CUSTOMER", totalPrice: 10, userId: 2 }])
        .mockResolvedValueOnce([{ available: 0 }]),
      reservation: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    } as any;

    await expect(reserveOrderInventory(tx, [
      { productVariantId: 4, quantity: 1 },
      { productVariantId: 9, quantity: 2 },
    ], 12)).rejects.toMatchObject({
      name: "InsufficientStockError",
      productVariantId: 9,
      requestedQuantity: 2,
      availableQuantity: 0,
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(tx.reservation.create).toHaveBeenCalledTimes(1);
  });

  it("consumes an active reservation once and records the inventory sale", async () => {
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ id: 11, status: "PENDING", source: "CUSTOMER", totalPrice: 10, userId: 2 }])
        .mockResolvedValueOnce([{ id: 21, productVariantId: 4, quantity: 2 }])
        .mockResolvedValueOnce([{ stock: 5, totalCost: 50 }])
        .mockResolvedValueOnce([{ id: 11, status: "PENDING", source: "CUSTOMER", totalPrice: 10, userId: 2 }])
        .mockResolvedValueOnce([]),
      reservation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      inventory: { create: jest.fn().mockResolvedValue({ id: 31 }) },
    } as any;

    await expect(consumeActiveReservations(tx, 11, 2)).resolves.toEqual({ consumed: 1 });
    await expect(consumeActiveReservations(tx, 11, 2)).resolves.toEqual({ consumed: 0 });
    expect(tx.reservation.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.inventory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        productVariantId: 4,
        quantity: 2,
        unitCost: 10,
        totalCost: 20,
        createdById: 2,
      }),
    });
  });
});
