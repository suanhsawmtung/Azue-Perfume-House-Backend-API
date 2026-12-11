import {
  OrderPaymentStatus,
  RefundStatus,
  TransactionDirection,
  TransactionType,
} from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));
jest.mock("../../../src/services/order/order.helpers", () => ({
  findOrderRecordByCode: jest.fn(),
}));
jest.mock("../../../src/services/order/order-locking", () => ({
  lockOrderForUpdate: jest.fn(),
}));
jest.mock("../../../src/services/payment/financial.helpers", () => ({
  getOrderFinancialTotals: jest.fn(),
  recalculateOrderPaymentStatus: jest.fn(),
}));
jest.mock("../../../src/services/refund/refund.helpers", () => ({
  findRefundByIdWithOrder: jest.fn(),
  findRefundById: jest.fn(),
  buildRefundWhereClause: jest.fn(),
  parseRefundQueryParams: jest.fn(),
  updateRefundRecord: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { findOrderRecordByCode } from "../../../src/services/order/order.helpers";
import { lockOrderForUpdate } from "../../../src/services/order/order-locking";
import { findRefundByIdWithOrder } from "../../../src/services/refund/refund.helpers";
import {
  getOrderFinancialTotals,
  recalculateOrderPaymentStatus,
} from "../../../src/services/payment/financial.helpers";
import { AdminRefundService } from "../../../src/services/refund/admin.service";

const orderId = 5;
const orderCode = "AZUE-5";
const adminId = 10;
const totalPrice = 200;

const order = {
  id: orderId,
  code: orderCode,
  totalPrice,
  deletedAt: null,
};

const lockedOrder = {
  id: orderId,
  status: "ACCEPTED",
  source: "ADMIN",
  totalPrice,
  userId: 1,
  updatedAt: new Date(),
};

const freshOrder = {
  id: orderId,
  code: orderCode,
  totalPrice,
  deletedAt: null,
};

const buildRefund = (amount: number) => ({
  id: 101,
  orderId,
  amount,
  reason: null,
  status: RefundStatus.SUCCESS,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
});

const buildTx = () => ({
  order: {
    findUnique: jest.fn().mockResolvedValue(freshOrder),
    update: jest.fn().mockResolvedValue({ id: orderId }),
  },
  refund: {
    create: jest.fn().mockResolvedValue(buildRefund(50)),
    findUnique: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  transaction: {
    create: jest.fn().mockResolvedValue({ id: 201 }),
  },
});

let tx: any;

const service = new AdminRefundService();

beforeEach(() => {
  jest.clearAllMocks();
  tx = buildTx();
  (prisma.$transaction as jest.Mock).mockImplementation(
    async (callback: any) => callback(tx)
  );
  (findOrderRecordByCode as jest.Mock).mockResolvedValue(order);
  (findRefundByIdWithOrder as jest.Mock).mockResolvedValue({
    id: 101,
    orderId,
    amount: 40,
    status: RefundStatus.SUCCESS,
    deletedAt: null,
    order: { id: orderId, code: orderCode, totalPrice, status: "ACCEPTED" },
  });
  (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
  (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
    approvedPaymentsTotal: 100,
    successfulRefundsTotal: 0,
  });
  (recalculateOrderPaymentStatus as jest.Mock).mockResolvedValue({
    approvedPaymentsTotal: 100,
    successfulRefundsTotal: 0,
    paymentStatus: OrderPaymentStatus.PARTIALLY_REFUNDED,
  });
});

describe("AdminRefundService.createRefund", () => {
  describe("validation", () => {
    it.each([
      ["null", null],
      ["undefined", undefined],
      ["zero", 0],
      ["negative", -10],
      ["NaN", NaN],
      ["Infinity", Infinity],
    ])("rejects %s amount", async (_label, amount) => {
      await expect(
        service.createRefund(
          { orderCode, amount: amount as any, reason: "test" },
          adminId
        )
      ).rejects.toMatchObject({
        status: 400,
        code: expect.anything(),
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("rejects amount exceeding remaining refundable balance", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 0,
      });
      await expect(
        service.createRefund(
          { orderCode, amount: 150, reason: "test" },
          adminId
        )
      ).rejects.toMatchObject({ status: 400 });
      expect(tx.refund.create).not.toHaveBeenCalled();
    });

    it("rejects numeric string amount exceeding remaining refundable balance", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 0,
      });
      await expect(
        service.createRefund(
          { orderCode, amount: "150", reason: "test" },
          adminId
        )
      ).rejects.toMatchObject({ status: 400 });
      expect(tx.refund.create).not.toHaveBeenCalled();
    });

    it("rejects when already fully refunded (zero remaining balance)", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 100,
      });
      await expect(
        service.createRefund(
          { orderCode, amount: 1, reason: "test" },
          adminId
        )
      ).rejects.toMatchObject({ status: 400 });
      expect(tx.refund.create).not.toHaveBeenCalled();
    });

    it("rejects when multiple successful refunds would cumulatively exceed approved payments", async () => {
      // Approved 100, already refunded 80 → remaining 20. New refund of 30 exceeds it.
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 80,
      });
      await expect(
        service.createRefund(
          { orderCode, amount: 30, reason: "test" },
          adminId
        )
      ).rejects.toMatchObject({ status: 400 });
      expect(tx.refund.create).not.toHaveBeenCalled();
    });

    it("returns 404 when order does not exist", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(null);
      await expect(
        service.createRefund(
          { orderCode, amount: 10, reason: "test" },
          adminId
        )
      ).rejects.toMatchObject({ status: 404 });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("returns 404 when locked order is not found", async () => {
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(null);
      await expect(
        service.createRefund(
          { orderCode, amount: 10, reason: "test" },
          adminId
        )
      ).rejects.toMatchObject({ status: 404 });
      expect(tx.refund.create).not.toHaveBeenCalled();
    });
  });

  describe("successful refund", () => {
    it("creates a valid partial refund with correct ledger and payment status", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 0,
      });
      tx.refund.create.mockResolvedValue(buildRefund(40));

      const result = await service.createRefund(
        { orderCode, amount: 40, reason: "Partial refund" },
        adminId
      );

      expect(result.success).toBe(true);
      expect(result.message).toBe("Refund created successfully.");
      expect(result.data.status).toBe(RefundStatus.SUCCESS);
      expect(result.data.amount).toBe(40);
      expect(result.data.orderId).toBe(orderId);

      // Ledger entry: REFUND / OUT with createdById (data is nested under .data)
      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
      const ledgerInput = tx.transaction.create.mock.calls[0][0].data;
      expect(ledgerInput.type).toBe(TransactionType.REFUND);
      expect(ledgerInput.direction).toBe(TransactionDirection.OUT);
      expect(ledgerInput.amount).toBe(40);
      expect(ledgerInput.source).toBe(`Order: ${orderCode}`);
      expect(ledgerInput.createdById).toBe(adminId);

      // Order.paymentStatus recalculated with fresh totalPrice
      expect(recalculateOrderPaymentStatus).toHaveBeenCalledTimes(1);
      expect(recalculateOrderPaymentStatus).toHaveBeenCalledWith(
        tx,
        orderId,
        totalPrice
      );
    });

    it("accepts numeric string amount \"40\" and normalizes it", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 0,
      });
      tx.refund.create.mockResolvedValue(buildRefund(40));

      const result = await service.createRefund(
        { orderCode, amount: "40", reason: "Numeric string" },
        adminId
      );

      expect(result.success).toBe(true);
      expect(result.data.amount).toBe(40);
      expect(result.data.status).toBe(RefundStatus.SUCCESS);

      const ledgerInput = tx.transaction.create.mock.calls[0][0].data;
      expect(ledgerInput.amount).toBe(40);
      expect(ledgerInput.createdById).toBe(adminId);

      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
      expect(recalculateOrderPaymentStatus).toHaveBeenCalledTimes(1);
    });

    it("accepts numeric string amount \"40.50\" and normalizes it", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 0,
      });
      tx.refund.create.mockResolvedValue(buildRefund(40.5));

      const result = await service.createRefund(
        { orderCode, amount: "40.50", reason: "Decimal numeric string" },
        adminId
      );

      expect(result.success).toBe(true);
      expect(result.data.amount).toBe(40.5);
      expect(result.data.status).toBe(RefundStatus.SUCCESS);

      const ledgerInput = tx.transaction.create.mock.calls[0][0].data;
      expect(ledgerInput.amount).toBe(40.5);
      expect(ledgerInput.createdById).toBe(adminId);

      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
      expect(recalculateOrderPaymentStatus).toHaveBeenCalledTimes(1);
    });

    it("creates a valid full refund (amount equals remaining balance)", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 0,
      });
      tx.refund.create.mockResolvedValue(buildRefund(100));

      const result = await service.createRefund(
        { orderCode, amount: 100, reason: "Full refund" },
        adminId
      );

      expect(result.success).toBe(true);
      expect(result.data.amount).toBe(100);
      expect(result.data.status).toBe(RefundStatus.SUCCESS);
      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
      expect(recalculateOrderPaymentStatus).toHaveBeenCalledTimes(1);
    });

    it("counts already successful non-deleted refunds against the balance", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 30,
      });
      tx.refund.create.mockResolvedValue(buildRefund(20));

      await service.createRefund(
        { orderCode, amount: 20, reason: "test" },
        adminId
      );

      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
      expect(recalculateOrderPaymentStatus).toHaveBeenCalledTimes(1);
    });
  });

  describe("locking and ordering", () => {
    it("acquires the order lock before any financial decision", async () => {
      await service.createRefund({ orderCode, amount: 40, reason: "test" }, adminId);

      expect(lockOrderForUpdate).toHaveBeenCalledTimes(1);
      expect(lockOrderForUpdate).toHaveBeenCalledWith(tx, orderId);
      const lockOrder = lockOrderForUpdate.mock.invocationCallOrder[0];
      const totalsOrder = getOrderFinancialTotals.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(totalsOrder);
    });

    it("re-reads the order after acquiring the lock", async () => {
      await service.createRefund({ orderCode, amount: 40, reason: "test" }, adminId);

      expect(tx.order.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.order.findUnique).toHaveBeenCalledWith({ where: { id: orderId } });
    });

    it("uses fresh financial totals from inside the transaction", async () => {
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 250,
        successfulRefundsTotal: 70,
      });
      await service.createRefund({ orderCode, amount: 60, reason: "test" }, adminId);

      expect(getOrderFinancialTotals).toHaveBeenCalledTimes(1);
      expect(getOrderFinancialTotals).toHaveBeenCalledWith(tx, orderId);
    });
  });

  describe("concurrency", () => {
    it("acquires the lock for each concurrent refund attempt", async () => {
      await Promise.all([
        service.createRefund({ orderCode, amount: 40, reason: "a" }, adminId),
        service.createRefund({ orderCode, amount: 30, reason: "b" }, adminId),
      ]);

      expect(lockOrderForUpdate).toHaveBeenCalledTimes(2);
      expect(getOrderFinancialTotals).toHaveBeenCalledTimes(2);
      expect(tx.refund.create).toHaveBeenCalledTimes(2);
    });
  });

  describe("rollback", () => {
    it("rolls back if ledger creation fails", async () => {
      tx.transaction.create.mockRejectedValue(new Error("ledger failure"));

      await expect(
        service.createRefund({ orderCode, amount: 40, reason: "test" }, adminId)
      ).rejects.toThrow("ledger failure");

      expect(tx.refund.create).toHaveBeenCalledTimes(1);
      expect(recalculateOrderPaymentStatus).not.toHaveBeenCalled();
    });

    it("rolls back if payment-status recalculation fails", async () => {
      (recalculateOrderPaymentStatus as jest.Mock).mockRejectedValue(
        new Error("recalc failure")
      );

      await expect(
        service.createRefund({ orderCode, amount: 40, reason: "test" }, adminId)
      ).rejects.toThrow("recalc failure");

      expect(tx.refund.create).toHaveBeenCalledTimes(1);
      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("compatibility", () => {
    it("preserves existing API request and response shapes", async () => {
      tx.refund.create.mockResolvedValue(buildRefund(40));

      const result = await service.createRefund(
        { orderCode, amount: 40, reason: "Compatibility check" },
        adminId
      );

      expect(result).toMatchObject({
        success: true,
        data: {
          status: RefundStatus.SUCCESS,
          orderId,
        },
        message: "Refund created successfully.",
      });
      // createdById is never accepted from request body; only injected by controller
      expect(result.data.createdById).toBeUndefined();
    });

    it("does not add paymentId to the refund (Order-level association preserved)", async () => {
      await service.createRefund({ orderCode, amount: 40, reason: "test" }, adminId);

      const refundInput = tx.refund.create.mock.calls[0][0].data;
      expect(refundInput.order).toEqual({ connect: { id: orderId } });
      expect(refundInput.paymentId).toBeUndefined();
    });
  });
});

describe("AdminRefundService.deleteRefund (void)", () => {
  const refundId = 101;
  const voidReason = "Incorrect refund amount";

  const makeSuccessRefund = (overrides: Record<string, unknown> = {}) => ({
    id: refundId,
    orderId,
    amount: 40,
    reason: "Partial refund",
    status: RefundStatus.SUCCESS,
    deletedAt: null,
    voidedAt: null,
    voidedById: null,
    voidReason: null,
    ...overrides,
  });

  const setupSuccessTx = (refundOverrides: Record<string, unknown> = {}) => {
    tx.refund.findUnique.mockResolvedValue(makeSuccessRefund(refundOverrides));
  };

  it("voids a SUCCESS refund, writes audit fields, creates one REVERSAL/IN ledger entry, and recalculates payment status", async () => {
    setupSuccessTx();

    const result = await service.deleteRefund(refundId, {
      voidReason,
      voidById: adminId,
    });

    expect(result.success).toBe(true);
    expect(result.data).toBeNull();
    expect(result.message).toBe("Refund deleted/voided successfully.");

    // Conditional update with VOIDED + audit fields (data nested under .data)
    expect(tx.refund.updateMany).toHaveBeenCalledTimes(1);
    const updateArg = tx.refund.updateMany.mock.calls[0][0];
    expect(updateArg.where).toEqual({
      id: refundId,
      status: RefundStatus.SUCCESS,
      deletedAt: null,
    });
    expect(updateArg.data.status).toBe(RefundStatus.VOIDED);
    expect(updateArg.data.voidedAt).toBeInstanceOf(Date);
    expect(updateArg.data.voidedById).toBe(adminId);
    expect(updateArg.data.voidReason).toBe(voidReason);

    // Exactly one REVERSAL / IN ledger entry with original amount + createdById
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
    const ledgerInput = tx.transaction.create.mock.calls[0][0].data;
    expect(ledgerInput.type).toBe(TransactionType.REVERSAL);
    expect(ledgerInput.direction).toBe(TransactionDirection.IN);
    expect(ledgerInput.amount).toBe(40);
    expect(ledgerInput.source).toBe(`Refund Reversal: Order: ${orderCode}`);
    expect(ledgerInput.createdById).toBe(adminId);

    // Payment status recalculated with fresh locked total
    expect(recalculateOrderPaymentStatus).toHaveBeenCalledTimes(1);
    expect(recalculateOrderPaymentStatus).toHaveBeenCalledWith(
      tx,
      orderId,
      totalPrice
    );
  });

  it.each([RefundStatus.PENDING, RefundStatus.FAILED, RefundStatus.VOIDED])(
    "rejects voiding a %s refund and creates no reversal",
    async (status) => {
      setupSuccessTx({ status });

      await expect(
        service.deleteRefund(refundId, { voidReason, voidById: adminId })
      ).rejects.toMatchObject({ status: 400 });

      expect(tx.refund.updateMany).not.toHaveBeenCalled();
      expect(tx.transaction.create).not.toHaveBeenCalled();
    }
  );

  it("returns 404 when the refund does not exist", async () => {
    (findRefundByIdWithOrder as jest.Mock).mockResolvedValue(null);

    await expect(
      service.deleteRefund(refundId, { voidReason, voidById: adminId })
    ).rejects.toMatchObject({ status: 404 });

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("returns 404 when the refund is deleted after lookup", async () => {
    setupSuccessTx({ deletedAt: new Date() });

    await expect(
      service.deleteRefund(refundId, { voidReason, voidById: adminId })
    ).rejects.toMatchObject({ status: 404 });

    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it("rejects when the refund belongs to a different order than locked", async () => {
    setupSuccessTx({ orderId: 999 });

    await expect(
      service.deleteRefund(refundId, { voidReason, voidById: adminId })
    ).rejects.toMatchObject({ status: 400 });

    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it.each([
    ["null", null],
    ["zero", 0],
    ["negative", -10],
    ["NaN", NaN],
    ["Infinity", Infinity],
  ])("rejects void when original refund amount is %s and creates no reversal", async (_label, amount) => {
    setupSuccessTx({ amount });

    await expect(
      service.deleteRefund(refundId, { voidReason, voidById: adminId })
    ).rejects.toMatchObject({ status: 400 });

    expect(tx.refund.updateMany).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it("creates no reversal and returns 409 when the conditional update matches zero rows", async () => {
    setupSuccessTx();
    tx.refund.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.deleteRefund(refundId, { voidReason, voidById: adminId })
    ).rejects.toMatchObject({ status: 409 });

    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(recalculateOrderPaymentStatus).not.toHaveBeenCalled();
  });

  it("does not create a duplicate reversal on a repeated void attempt", async () => {
    setupSuccessTx();

    await service.deleteRefund(refundId, { voidReason, voidById: adminId });
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);

    // Second attempt: refund is now VOIDED, so the status guard rejects it.
    tx.refund.findUnique.mockResolvedValue(
      makeSuccessRefund({ status: RefundStatus.VOIDED })
    );

    await expect(
      service.deleteRefund(refundId, { voidReason, voidById: adminId })
    ).rejects.toMatchObject({ status: 400 });

    // No duplicate reversal entry.
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
    expect(tx.refund.updateMany).toHaveBeenCalledTimes(1);
  });

  it("rolls back if reversal ledger creation fails", async () => {
    setupSuccessTx();
    tx.transaction.create.mockRejectedValue(new Error("ledger failure"));

    await expect(
      service.deleteRefund(refundId, { voidReason, voidById: adminId })
    ).rejects.toThrow("ledger failure");

    expect(tx.refund.updateMany).toHaveBeenCalledTimes(1);
    expect(recalculateOrderPaymentStatus).not.toHaveBeenCalled();
  });

  it("rolls back if payment-status recalculation fails", async () => {
    setupSuccessTx();
    (recalculateOrderPaymentStatus as jest.Mock).mockRejectedValue(
      new Error("recalc failure")
    );

    await expect(
      service.deleteRefund(refundId, { voidReason, voidById: adminId })
    ).rejects.toThrow("recalc failure");

    expect(tx.refund.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
  });

  it("acquires the order lock before status and financial decisions", async () => {
    setupSuccessTx();

    await service.deleteRefund(refundId, { voidReason, voidById: adminId });

    expect(lockOrderForUpdate).toHaveBeenCalledTimes(1);
    expect(lockOrderForUpdate).toHaveBeenCalledWith(tx, orderId);
    const lockOrder = lockOrderForUpdate.mock.invocationCallOrder[0];
    const findUniqueOrder = tx.refund.findUnique.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(findUniqueOrder);
  });
});
