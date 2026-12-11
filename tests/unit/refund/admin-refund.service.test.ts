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

import { prisma } from "../../../src/lib/prisma";
import { findOrderRecordByCode } from "../../../src/services/order/order.helpers";
import { lockOrderForUpdate } from "../../../src/services/order/order-locking";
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
