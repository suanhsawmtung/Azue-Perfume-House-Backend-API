import { InventoryType, Prisma, ReservationStatus } from "@prisma/client";
import { lockOrderForUpdate } from "../order/order-locking";

export type ReservationRequest = {
  productVariantId: number;
  quantity: number;
};

export class InsufficientStockError extends Error {
  constructor(
    public readonly productVariantId: number,
    public readonly requestedQuantity: number,
    public readonly availableQuantity: number,
  ) {
    super(`Insufficient available stock for product variant ${productVariantId}.`);
    this.name = "InsufficientStockError";
  }
}

export const aggregateReservationRequests = (
  requests: ReservationRequest[],
): ReservationRequest[] => {
  const quantities = new Map<number, number>();
  for (const request of requests) {
    if (!Number.isInteger(request.productVariantId) || request.productVariantId <= 0) {
      throw new Error("Product variant ID must be a positive integer.");
    }
    if (!Number.isInteger(request.quantity) || request.quantity <= 0) {
      throw new Error("Reservation quantity must be a positive integer.");
    }
    const combinedQuantity =
      (quantities.get(request.productVariantId) ?? 0) + request.quantity;
    if (!Number.isSafeInteger(combinedQuantity) || combinedQuantity > 32_767) {
      throw new Error("Aggregated reservation quantity exceeds the supported order item range.");
    }
    quantities.set(
      request.productVariantId,
      combinedQuantity,
    );
  }

  return [...quantities.entries()]
    .sort(([left], [right]) => left - right)
    .map(([productVariantId, quantity]) => ({ productVariantId, quantity }));
};

const getAvailableQuantity = async (
  tx: Prisma.TransactionClient,
  productVariantId: number,
) => {
  const rows = await tx.$queryRaw<{ available: number }[]>`
    SELECT COALESCE("stock" - "reserved", 0)::int AS "available"
    FROM "ProductVariant"
    WHERE "id" = ${productVariantId}
      AND "isActive" = TRUE
      AND "deletedAt" IS NULL
  `;
  return rows[0]?.available ?? 0;
};

export const reserveOrderInventory = async (
  tx: Prisma.TransactionClient,
  requests: ReservationRequest[],
  orderId?: number,
) => {
  const aggregated = aggregateReservationRequests(requests);
  if (orderId !== undefined && !await lockOrderForUpdate(tx, orderId)) {
    throw new Error("Order not found.");
  }

  const variants = await tx.productVariant.findMany({
    where: { id: { in: aggregated.map((item) => item.productVariantId) }, isActive: true, deletedAt: null },
    select: { id: true },
  });
  const existingIds = new Set(variants.map((variant) => variant.id));

  for (const item of aggregated) {
    if (!existingIds.has(item.productVariantId)) {
      throw new InsufficientStockError(item.productVariantId, item.quantity, 0);
    }

    const changed = await tx.$executeRaw`
      UPDATE "ProductVariant"
      SET "reserved" = "reserved" + ${item.quantity}, "updatedAt" = NOW()
      WHERE "id" = ${item.productVariantId}
        AND "isActive" = TRUE
        AND "deletedAt" IS NULL
        AND "stock" - "reserved" >= ${item.quantity}
    `;
    if (changed !== 1) {
      throw new InsufficientStockError(
        item.productVariantId,
        item.quantity,
        await getAvailableQuantity(tx, item.productVariantId),
      );
    }

    if (orderId !== undefined) {
      await tx.reservation.create({
        data: { orderId, productVariantId: item.productVariantId, quantity: item.quantity, status: ReservationStatus.ACTIVE },
      });
    }
  }

  return aggregated;
};

const lockActiveReservations = async (tx: Prisma.TransactionClient, orderId: number) => {
  const order = await lockOrderForUpdate(tx, orderId);
  if (!order) throw new Error("Order not found.");
  return tx.$queryRaw<{ id: number; productVariantId: number; quantity: number }[]>`
    SELECT "id", "productVariantId", "quantity"
    FROM "Reservation"
    WHERE "orderId" = ${orderId} AND "status" = 'ACTIVE'
    ORDER BY "productVariantId" ASC, "id" ASC
    FOR UPDATE
  `;
};

export const releaseActiveReservations = async (tx: Prisma.TransactionClient, orderId: number) => {
  const reservations = await lockActiveReservations(tx, orderId);
  let released = 0;
  for (const reservation of reservations) {
    const changed = await tx.reservation.updateMany({
      where: { id: reservation.id, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.RELEASED },
    });
    if (changed.count !== 1) continue;

    const decremented = await tx.$executeRaw`
      UPDATE "ProductVariant"
      SET "reserved" = "reserved" - ${reservation.quantity}, "updatedAt" = NOW()
      WHERE "id" = ${reservation.productVariantId}
        AND "reserved" >= ${reservation.quantity}
    `;
    if (decremented !== 1) throw new Error("Reservation invariant would be violated.");
    released += 1;
  }
  return { released };
};

export const consumeActiveReservations = async (
  tx: Prisma.TransactionClient,
  orderId: number,
  createdById?: number,
) => {
  const reservations = await lockActiveReservations(tx, orderId);
  let consumed = 0;
  for (const reservation of reservations) {
    const variantRows = await tx.$queryRaw<{ stock: number; totalCost: number }[]>`
      SELECT "stock", "totalCost"
      FROM "ProductVariant"
      WHERE "id" = ${reservation.productVariantId}
      FOR UPDATE
    `;
    const variant = variantRows[0];
    if (!variant || variant.stock < reservation.quantity || variant.stock <= 0) {
      throw new Error("Stock invariant would be violated.");
    }
    const unitCost = Number(variant.totalCost) / variant.stock;
    const totalCost = unitCost * reservation.quantity;
    const changed = await tx.reservation.updateMany({
      where: { id: reservation.id, status: ReservationStatus.ACTIVE },
      data: { status: ReservationStatus.CONSUMED },
    });
    if (changed.count !== 1) continue;

    const decremented = await tx.$executeRaw`
      UPDATE "ProductVariant"
      SET "stock" = "stock" - ${reservation.quantity},
          "reserved" = "reserved" - ${reservation.quantity},
          "totalCost" = "totalCost" - ${totalCost},
          "updatedAt" = NOW()
      WHERE "id" = ${reservation.productVariantId}
        AND "stock" >= ${reservation.quantity}
        AND "reserved" >= ${reservation.quantity}
    `;
    if (decremented !== 1) throw new Error("Stock invariant would be violated.");

    await tx.inventory.create({
      data: {
        productVariantId: reservation.productVariantId,
        type: InventoryType.SALE,
        quantity: reservation.quantity,
        unitCost,
        totalCost,
        createdById: createdById ?? null,
      },
    });
    consumed += 1;
  }
  return { consumed };
};

export const assertStockAdjustmentAllowed = (stock: number, reserved: number, decrement: number) => {
  if (decrement <= 0 || !Number.isInteger(decrement)) throw new Error("Stock decrement must be a positive integer.");
  if (stock - decrement < reserved) throw new Error("Stock cannot be reduced below reserved quantity.");
};
