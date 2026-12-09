import { OrderStatus, Prisma } from "@prisma/client";

export const ORDER_STATUS_FLOW: Record<OrderStatus, readonly OrderStatus[]> = {
  [OrderStatus.PENDING]: [OrderStatus.ACCEPTED, OrderStatus.REJECTED, OrderStatus.CANCELLED],
  [OrderStatus.ACCEPTED]: [OrderStatus.SHIPPED, OrderStatus.CANCELLED, OrderStatus.PENDING],
  [OrderStatus.SHIPPED]: [OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.ACCEPTED],
  [OrderStatus.DELIVERED]: [OrderStatus.DONE, OrderStatus.SHIPPED],
  [OrderStatus.REJECTED]: [OrderStatus.PENDING],
  [OrderStatus.DONE]: [],
  [OrderStatus.CANCELLED]: [],
};

export type LockedOrder = {
  id: number;
  status: OrderStatus;
  source: "CUSTOMER" | "ADMIN";
  totalPrice: unknown;
  userId: number;
  updatedAt: Date;
};

export const lockOrderForUpdate = async (
  tx: Prisma.TransactionClient,
  orderId: number,
): Promise<LockedOrder | null> => {
  const rows = await tx.$queryRaw<LockedOrder[]>`
    SELECT "id", "status", "source", "totalPrice", "userId", "updatedAt"
    FROM "Order"
    WHERE "id" = ${orderId} AND "deletedAt" IS NULL
    FOR UPDATE
  `;

  return rows[0] ?? null;
};

export const assertOrderStatusTransition = (
  current: OrderStatus,
  next: OrderStatus,
): void => {
  if (current === next) return;
  if (!ORDER_STATUS_FLOW[current]?.includes(next)) {
    throw new Error(`Status transition from ${current} to ${next} is not allowed.`);
  }
};

export const transitionOrderStatus = async (
  tx: Prisma.TransactionClient,
  orderId: number,
  nextStatus: OrderStatus,
  data: Pick<Prisma.OrderUpdateInput, "rejectedReason" | "cancelledReason"> = {},
) => {
  const order = await lockOrderForUpdate(tx, orderId);
  if (!order) throw new Error("Order not found.");
  assertOrderStatusTransition(order.status, nextStatus);

  return tx.order.update({
    where: { id: orderId },
    data: { status: nextStatus, ...data },
  });
};
