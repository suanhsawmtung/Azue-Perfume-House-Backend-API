import { OrderSource, OrderStatus } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { releaseActiveReservations } from "../inventory/reservation.service";
import { lockOrderForUpdate } from "./order-locking";

export const ORDER_EXPIRATION_CANCELLED_REASON =
  "Payment was not submitted before the payment submission deadline.";

export type ExpireOrderSkipReason =
  | "ORDER_NOT_FOUND"
  | "NOT_CUSTOMER_ORDER"
  | "NO_PAYMENT_DEADLINE"
  | "DEADLINE_NOT_PASSED"
  | "STATUS_NOT_ELIGIBLE"
  | "PAYMENT_ALREADY_SUBMITTED"
  | "ALREADY_HANDLED";

export interface ExpireOrderResult {
  expired: boolean;
  orderId: number;
  reason?: ExpireOrderSkipReason;
}

const ELIGIBLE_STATUSES: readonly OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.ACCEPTED,
];

/**
 * Expires a customer order whose payment-submission deadline has passed
 * without any Payment record being submitted.
 *
 * Runs in a single transaction: acquires the order row lock, re-reads fresh
 * PostgreSQL state (including database time), and — only when every guard
 * passes — conditionally cancels the order and releases its ACTIVE
 * reservations. Safe under retries, duplicate jobs, Cron reconciliation,
 * concurrent payment submission, and concurrent admin updates: the order
 * lock serializes decisions, the conditional update guarantees exactly one
 * cancellation, and any failure rolls back cancellation + release together.
 * PostgreSQL is the source of truth; job payload data is never trusted.
 */
export const expireOrderIfNeeded = async (
  orderId: number,
): Promise<ExpireOrderResult> => {
  return prisma.$transaction(async (tx) => {
    const skipped = (reason: ExpireOrderSkipReason): ExpireOrderResult => ({
      expired: false,
      orderId,
      reason,
    });

    // 1. Acquire the order lock before any status/financial decision.
    //    lockOrderForUpdate filters deletedAt, so missing/deleted → null.
    const lockedOrder = await lockOrderForUpdate(tx, orderId);
    if (!lockedOrder) {
      return skipped("ORDER_NOT_FOUND");
    }

    // 2. Re-read the order after acquiring the lock (fresh row state).
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order || order.deletedAt !== null) {
      return skipped("ORDER_NOT_FOUND");
    }

    if (order.source !== OrderSource.CUSTOMER) {
      return skipped("NOT_CUSTOMER_ORDER");
    }

    // 3. Database wall-clock time + persisted deadline, evaluated AFTER the
    //    lock is held. clock_timestamp() reads the real clock at query
    //    execution; NOW() would be frozen at transaction start and could
    //    miss expirations when lock contention delays past the deadline.
    const deadlineRows = await tx.$queryRaw<
      { now: Date; deadline: Date | null }[]
    >`
      SELECT clock_timestamp() as "now", "paymentSubmissionDeadline" as "deadline"
      FROM "Order" WHERE "id" = ${orderId}
    `;
    const now = deadlineRows[0]?.now ?? null;
    const deadline = deadlineRows[0]?.deadline ?? null;

    if (!deadline) {
      return skipped("NO_PAYMENT_DEADLINE");
    }
    if (!now || now <= deadline) {
      return skipped("DEADLINE_NOT_PASSED");
    }

    if (!ELIGIBLE_STATUSES.includes(order.status)) {
      return skipped("STATUS_NOT_ELIGIBLE");
    }

    // 4. Any non-deleted Payment record (any status) means the customer
    //    submitted payment in time — including one still PENDING review.
    const paymentCount = await tx.payment.count({
      where: { orderId, deletedAt: null },
    });
    if (paymentCount > 0) {
      return skipped("PAYMENT_ALREADY_SUBMITTED");
    }

    // 5. Conditional cancellation: exactly one row must transition.
    const updatedCount = await tx.order.updateMany({
      where: {
        id: orderId,
        status: { in: [...ELIGIBLE_STATUSES] },
        deletedAt: null,
      },
      data: {
        status: OrderStatus.CANCELLED,
        cancelledReason: ORDER_EXPIRATION_CANCELLED_REASON,
      },
    });
    if (updatedCount.count !== 1) {
      return skipped("ALREADY_HANDLED");
    }

    // 6. Release ACTIVE reservations exactly once (existing implementation).
    await releaseActiveReservations(tx, orderId);

    return { expired: true, orderId };
  });
};
