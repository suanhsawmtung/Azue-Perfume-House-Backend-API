import {
  OrderSource,
  OrderStatus,
  ReservationStatus,
} from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));
jest.mock("../../../src/services/order/order-locking", () => ({
  lockOrderForUpdate: jest.fn(),
}));
jest.mock("../../../src/services/inventory/reservation.service", () => ({
  releaseActiveReservations: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { releaseActiveReservations } from "../../../src/services/inventory/reservation.service";
import { lockOrderForUpdate } from "../../../src/services/order/order-locking";
import {
  ORDER_EXPIRATION_CANCELLED_REASON,
  expireOrderIfNeeded,
} from "../../../src/services/order/order-expiration.service";

const orderId = 31;
const dbNow = new Date("2026-12-12T00:00:00.000Z");
const pastDeadline = new Date("2026-12-11T00:00:00.000Z");

const lockedOrder = {
  id: orderId,
  status: OrderStatus.PENDING,
  source: OrderSource.CUSTOMER,
  totalPrice: 100,
  userId: 9,
  updatedAt: new Date(),
};

const freshOrder = (overrides: Record<string, unknown> = {}) => ({
  id: orderId,
  source: OrderSource.CUSTOMER,
  status: OrderStatus.PENDING,
  deletedAt: null,
  paymentSubmissionDeadline: pastDeadline,
  ...overrides,
});

const buildTx = () => ({
  order: {
    findUnique: jest.fn().mockResolvedValue(freshOrder()),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  payment: {
    count: jest.fn().mockResolvedValue(0),
  },
  $queryRaw: jest
    .fn()
    .mockResolvedValue([{ now: dbNow, deadline: pastDeadline }]),
});

let tx: any;

beforeEach(() => {
  jest.clearAllMocks();
  tx = buildTx();
  (prisma.$transaction as jest.Mock).mockImplementation(
    async (callback: any) => callback(tx),
  );
  (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
  (releaseActiveReservations as jest.Mock).mockResolvedValue({ released: 2 });
});

describe("expireOrderIfNeeded", () => {
  it("expires an eligible customer order, saves the cancellation reason, and releases ACTIVE reservations", async () => {
    const result = await expireOrderIfNeeded(orderId);

    expect(result).toEqual({ expired: true, orderId });

    expect(tx.order.updateMany).toHaveBeenCalledTimes(1);
    const updateArg = tx.order.updateMany.mock.calls[0][0];
    expect(updateArg.where).toEqual({
      id: orderId,
      status: { in: [OrderStatus.PENDING, OrderStatus.ACCEPTED] },
      deletedAt: null,
    });
    expect(updateArg.data).toEqual({
      status: OrderStatus.CANCELLED,
      cancelledReason: ORDER_EXPIRATION_CANCELLED_REASON,
    });

    expect(releaseActiveReservations).toHaveBeenCalledTimes(1);
    expect(releaseActiveReservations).toHaveBeenCalledWith(tx, orderId);
  });

  it("uses the existing ACTIVE-only release (no duplicate inventory logic)", async () => {
    await expireOrderIfNeeded(orderId);

    // releaseActiveReservations internally filters status=ACTIVE; the
    // expiration service must delegate rather than reimplement it.
    expect(releaseActiveReservations).toHaveBeenCalledWith(
      tx,
      orderId,
    );
    expect(tx.reservation).toBeUndefined();
  });

  it.each(["PENDING", "SUCCESS", "FAILED", "VOIDED"])(
    "does not expire when a non-deleted %s Payment record exists",
    async () => {
      tx.payment.count.mockResolvedValue(1);

      const result = await expireOrderIfNeeded(orderId);

      expect(result).toEqual({
        expired: false,
        orderId,
        reason: "PAYMENT_ALREADY_SUBMITTED",
      });
      // Status-agnostic existence check: ANY non-deleted Payment protects.
      expect(tx.payment.count).toHaveBeenCalledWith({
        where: { orderId, deletedAt: null },
      });
      expect(tx.order.updateMany).not.toHaveBeenCalled();
      expect(releaseActiveReservations).not.toHaveBeenCalled();
    },
  );

  it("expires when only soft-deleted Payment records exist", async () => {
    // The count query excludes soft-deleted rows (deletedAt: null), so a
    // deleted payment does not protect the order.
    tx.payment.count.mockResolvedValue(0);

    const result = await expireOrderIfNeeded(orderId);

    expect(result.expired).toBe(true);
    expect(tx.payment.count).toHaveBeenCalledWith({
      where: { orderId, deletedAt: null },
    });
    expect(releaseActiveReservations).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when the deadline has not passed (DB time <= deadline)", async () => {
    tx.$queryRaw.mockResolvedValue([{ now: pastDeadline, deadline: pastDeadline }]);

    const result = await expireOrderIfNeeded(orderId);

    expect(result).toEqual({
      expired: false,
      orderId,
      reason: "DEADLINE_NOT_PASSED",
    });
    expect(tx.order.updateMany).not.toHaveBeenCalled();
    expect(releaseActiveReservations).not.toHaveBeenCalled();
  });

  it("is a no-op when the deadline is null", async () => {
    tx.$queryRaw.mockResolvedValue([{ now: dbNow, deadline: null }]);

    const result = await expireOrderIfNeeded(orderId);

    expect(result).toEqual({
      expired: false,
      orderId,
      reason: "NO_PAYMENT_DEADLINE",
    });
    expect(tx.order.updateMany).not.toHaveBeenCalled();
    expect(releaseActiveReservations).not.toHaveBeenCalled();
  });

  it("is a no-op for ADMIN-source orders", async () => {
    tx.order.findUnique.mockResolvedValue(
      freshOrder({ source: OrderSource.ADMIN }),
    );

    const result = await expireOrderIfNeeded(orderId);

    expect(result).toEqual({
      expired: false,
      orderId,
      reason: "NOT_CUSTOMER_ORDER",
    });
    expect(tx.order.updateMany).not.toHaveBeenCalled();
    expect(releaseActiveReservations).not.toHaveBeenCalled();
  });

  it.each([OrderStatus.CANCELLED, OrderStatus.SHIPPED, OrderStatus.DONE, OrderStatus.REJECTED])(
    "is a no-op for ineligible status %s",
    async (status) => {
      tx.order.findUnique.mockResolvedValue(freshOrder({ status }));

      const result = await expireOrderIfNeeded(orderId);

      expect(result).toEqual({
        expired: false,
        orderId,
        reason: "STATUS_NOT_ELIGIBLE",
      });
      expect(tx.order.updateMany).not.toHaveBeenCalled();
      expect(releaseActiveReservations).not.toHaveBeenCalled();
    },
  );

  it("is a safe no-op when the order does not exist (lock returns null)", async () => {
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(null);

    const result = await expireOrderIfNeeded(orderId);

    expect(result).toEqual({
      expired: false,
      orderId,
      reason: "ORDER_NOT_FOUND",
    });
    expect(tx.order.findUnique).not.toHaveBeenCalled();
    expect(releaseActiveReservations).not.toHaveBeenCalled();
  });

  it("is a safe no-op when the order was soft-deleted after locking", async () => {
    tx.order.findUnique.mockResolvedValue(
      freshOrder({ deletedAt: new Date() }),
    );

    const result = await expireOrderIfNeeded(orderId);

    expect(result).toEqual({
      expired: false,
      orderId,
      reason: "ORDER_NOT_FOUND",
    });
    expect(tx.order.updateMany).not.toHaveBeenCalled();
    expect(releaseActiveReservations).not.toHaveBeenCalled();
  });

  it("does not release reservations when the conditional update affects zero rows", async () => {
    tx.order.updateMany.mockResolvedValue({ count: 0 });

    const result = await expireOrderIfNeeded(orderId);

    expect(result).toEqual({
      expired: false,
      orderId,
      reason: "ALREADY_HANDLED",
    });
    expect(releaseActiveReservations).not.toHaveBeenCalled();
  });

  it("duplicate execution cancels and releases exactly once", async () => {
    const first = await expireOrderIfNeeded(orderId);
    expect(first.expired).toBe(true);

    // Second run: the order is now CANCELLED, so the status guard no-ops.
    tx.order.findUnique.mockResolvedValue(
      freshOrder({ status: OrderStatus.CANCELLED }),
    );
    const second = await expireOrderIfNeeded(orderId);

    expect(second).toEqual({
      expired: false,
      orderId,
      reason: "STATUS_NOT_ELIGIBLE",
    });
    expect(tx.order.updateMany).toHaveBeenCalledTimes(1);
    expect(releaseActiveReservations).toHaveBeenCalledTimes(1);
  });

  it("rolls back (propagates) when reservation release fails", async () => {
    (releaseActiveReservations as jest.Mock).mockRejectedValue(
      new Error("release invariant violated"),
    );

    await expect(expireOrderIfNeeded(orderId)).rejects.toThrow(
      "release invariant violated",
    );

    // Cancellation was attempted inside the same transaction, so in
    // PostgreSQL the whole transaction (cancel + release) rolls back.
    expect(tx.order.updateMany).toHaveBeenCalledTimes(1);
  });

  it("acquires the order lock before any status or payment decision", async () => {
    await expireOrderIfNeeded(orderId);

    expect(lockOrderForUpdate).toHaveBeenCalledTimes(1);
    expect(lockOrderForUpdate).toHaveBeenCalledWith(tx, orderId);
    const lockOrder = (lockOrderForUpdate as jest.Mock).mock
      .invocationCallOrder[0];
    const findOrder = tx.order.findUnique.mock.invocationCallOrder[0];
    const nowQuery = tx.$queryRaw.mock.invocationCallOrder[0];
    const countPayments = tx.payment.count.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(findOrder);
    expect(lockOrder).toBeLessThan(nowQuery);
    expect(lockOrder).toBeLessThan(countPayments);
  });

  it("skips when a concurrent payment submission committed first (count > 0 under lock)", async () => {
    // Models the serialized outcome: submission won the order lock and its
    // Payment row is visible inside this transaction → expiration no-ops.
    tx.payment.count.mockResolvedValue(1);

    const result = await expireOrderIfNeeded(orderId);

    expect(result.expired).toBe(false);
    expect(releaseActiveReservations).not.toHaveBeenCalled();
  });

  it("keeps ReservationStatus import sanity (ACTIVE is the releasable state)", () => {
    expect(ReservationStatus.ACTIVE).toBe("ACTIVE");
  });

  // Regression (Codex review): PostgreSQL NOW() is fixed at transaction
  // start. If the expiration transaction begins before the deadline but
  // waits on the order lock until after it, NOW()-based checks wrongly
  // skip the expiration and BullMQ marks the job successful — a missed
  // expiration. The service must evaluate clock_timestamp() (real wall
  // clock at query execution) AFTER acquiring the lock.
  //
  // Limitation: mocked tests cannot reproduce true PostgreSQL transaction-
  // time/lock-wait behavior. These tests verify the post-lock wall-clock
  // query is used and that a post-deadline evaluation expires the order;
  // real lock-contention timing requires a PostgreSQL integration test.
  describe("post-lock database wall-clock regression", () => {
    it("evaluates clock_timestamp() (not NOW()) after acquiring the order lock", async () => {
      await expireOrderIfNeeded(orderId);

      const queryStrings = tx.$queryRaw.mock.calls.map((call: any[]) =>
        Array.from(call[0] as TemplateStringsArray).join(" "),
      );
      expect(queryStrings.some((sql: string) => sql.includes("clock_timestamp()"))).toBe(true);
      expect(queryStrings.some((sql: string) => /\bNOW\(\)/.test(sql))).toBe(false);

      const lockOrder = (lockOrderForUpdate as jest.Mock).mock
        .invocationCallOrder[0];
      const nowQueryOrder = tx.$queryRaw.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(nowQueryOrder);
    });

    it("expires when lock completes after the deadline (post-lock clock is past deadline)", async () => {
      // Model: transaction started before the deadline (a NOW()-based check
      // would have seen now <= deadline and skipped). The lock was granted
      // only after the deadline passed, so the post-lock clock_timestamp()
      // evaluation sees now > deadline and must expire the order.
      const justAfterDeadline = new Date(pastDeadline.getTime() + 1);
      tx.$queryRaw.mockResolvedValue([
        { now: justAfterDeadline, deadline: pastDeadline },
      ]);

      const result = await expireOrderIfNeeded(orderId);

      expect(result).toEqual({ expired: true, orderId });
      expect(tx.order.updateMany).toHaveBeenCalledTimes(1);
      expect(releaseActiveReservations).toHaveBeenCalledTimes(1);
    });
  });
});
