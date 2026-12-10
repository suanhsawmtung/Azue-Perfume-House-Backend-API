import { PaymentMethod, PaymentStatus, RefundStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));
jest.mock("../../../src/services/payment/payment.helpers", () => ({
  findPaymentById: jest.fn(),
}));
jest.mock("../../../src/services/order/order-locking", () => ({
  lockOrderForUpdate: jest.fn(),
}));
jest.mock("../../../src/services/payment/financial.helpers", () => ({
  getOrderFinancialTotals: jest.fn(),
  recalculateOrderPaymentStatus: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { findPaymentById } from "../../../src/services/payment/payment.helpers";
import { lockOrderForUpdate } from "../../../src/services/order/order-locking";
import {
  getOrderFinancialTotals,
  recalculateOrderPaymentStatus,
} from "../../../src/services/payment/financial.helpers";
import { AdminPaymentService } from "../../../src/services/payment/admin.service";

const orderId = 7;
const paymentId = 99;

const makePayment = (overrides: Record<string, unknown> = {}) => ({
  id: paymentId,
  orderId,
  method: PaymentMethod.BANK_TRANSFER,
  amount: null,
  status: PaymentStatus.PENDING,
  reference: null,
  note: "customer note",
  image: "proof.jpg",
  imagePublicId: "proof-pid",
  deletedAt: null,
  order: {
    id: orderId,
    code: "AZUE-7",
    totalPrice: 100.0,
    source: "CUSTOMER",
  },
  ...overrides,
});

const lockedOrder = {
  id: orderId,
  status: "PENDING",
  source: "CUSTOMER",
  totalPrice: 100.0,
  userId: 1,
  updatedAt: new Date(),
};

const buildTx = (payment: any, updatedPayment?: any) => {
  const findUniqueMock = jest
    .fn()
    .mockResolvedValueOnce(payment)
    .mockResolvedValueOnce(updatedPayment || payment);
  return {
    payment: {
      findUnique: findUniqueMock,
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    transaction: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    order: { update: jest.fn().mockResolvedValue({ id: orderId }) },
    refund: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }) },
  };
};

describe("admin payment verification", () => {
  beforeEach(() => jest.clearAllMocks());

  describe("approvePayment", () => {
    it("approves a PENDING payment with a valid amount", async () => {
      const payment = makePayment();
      const updatedPayment = { ...payment, status: PaymentStatus.SUCCESS, amount: 50 };
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment, updatedPayment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 0,
        successfulRefundsTotal: 0,
      });
      (recalculateOrderPaymentStatus as jest.Mock).mockResolvedValue({
        paymentStatus: "PARTIALLY_PAID",
        approvedPaymentsTotal: 50,
        successfulRefundsTotal: 0,
      });
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      const res = await svc.approvePayment(paymentId, 50);

      expect(res.success).toBe(true);
      expect(res.data.status).toBe(PaymentStatus.SUCCESS);
      expect(res.data.amount).toBe(50);
      expect(tx.payment.updateMany).toHaveBeenCalledWith({
        where: { id: paymentId, status: PaymentStatus.PENDING, deletedAt: null },
        data: { status: PaymentStatus.SUCCESS, amount: 50 },
      });
      expect(tx.transaction.create).toHaveBeenCalledWith({
        data: {
          type: "PAYMENT",
          direction: "IN",
          amount: 50,
          source: `Order: ${payment.order.code}`,
          reference: null,
          note: "customer note",
        },
      });
      expect(recalculateOrderPaymentStatus).toHaveBeenCalledWith(tx, orderId, 100.0);
    });

    it("rejects approval with missing amount", async () => {
      (findPaymentById as jest.Mock).mockResolvedValue(makePayment());
      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, undefined)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
    });

    it("rejects approval with zero amount", async () => {
      (findPaymentById as jest.Mock).mockResolvedValue(makePayment());
      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, 0)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
    });

    it("rejects approval with negative amount", async () => {
      (findPaymentById as jest.Mock).mockResolvedValue(makePayment());
      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, -10)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
    });

    it("rejects amount exceeding remaining balance", async () => {
      const payment = makePayment();
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 0,
        successfulRefundsTotal: 0,
      });
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, 150)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
      expect(tx.payment.updateMany).not.toHaveBeenCalled();
      expect(tx.transaction.create).not.toHaveBeenCalled();
    });

    it("rejects already SUCCESS payment", async () => {
      const payment = makePayment({ status: PaymentStatus.SUCCESS });
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, 50)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
    });

    it("rejects already FAILED payment", async () => {
      const payment = makePayment({ status: PaymentStatus.FAILED });
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, 50)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
    });

    it("rejects VOIDED payment", async () => {
      const payment = makePayment({ status: PaymentStatus.VOIDED });
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, 50)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
    });

    it("rejects soft-deleted payment", async () => {
      const payment = makePayment({ deletedAt: new Date() });
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, 50)).rejects.toMatchObject({
        status: 404,
        code: "Error_NotFound",
      });
    });

    it("fully paid order cannot accept another positive payment", async () => {
      const payment = makePayment();
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 100.0,
        successfulRefundsTotal: 0,
      });
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, 10)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
      expect(tx.payment.updateMany).not.toHaveBeenCalled();
    });

    it("second approval attempt for same payment is rejected (no duplicate ledger)", async () => {
      const payment = makePayment();
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 0,
        successfulRefundsTotal: 0,
      });
      (recalculateOrderPaymentStatus as jest.Mock).mockResolvedValue({
        paymentStatus: "PAID",
        approvedPaymentsTotal: 100,
        successfulRefundsTotal: 0,
      });
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      const res1 = await svc.approvePayment(paymentId, 100);
      expect(res1.success).toBe(true);

      // Second call - payment is now SUCCESS, rejected at status check inside tx
      const successPayment = makePayment({ status: PaymentStatus.SUCCESS });
      (findPaymentById as jest.Mock).mockResolvedValue(successPayment);
      const tx2 = buildTx(successPayment);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx2));

      await expect(svc.approvePayment(paymentId, 50)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
    });

    it("two different payments for same order cannot collectively exceed payable balance", async () => {
      const payment = makePayment({ id: 1 });
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 90,
        successfulRefundsTotal: 0,
      });
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      // 100 - 90 = 10 remaining, trying to approve 20 should fail
      await expect(svc.approvePayment(1, 20)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
      expect(tx.payment.updateMany).not.toHaveBeenCalled();
      expect(tx.transaction.create).not.toHaveBeenCalled();
    });
  });

  describe("rejectPayment", () => {
    it("rejects a PENDING payment and transitions to FAILED", async () => {
      const payment = makePayment();
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      const res = await svc.rejectPayment(paymentId);

      expect(res.success).toBe(true);
      expect(tx.payment.updateMany).toHaveBeenCalledWith({
        where: { id: paymentId, status: PaymentStatus.PENDING, deletedAt: null },
        data: { status: PaymentStatus.FAILED },
      });
      expect(tx.transaction.create).not.toHaveBeenCalled();
    });

    it("rejects non-PENDING payment", async () => {
      const payment = makePayment({ status: PaymentStatus.SUCCESS });
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.rejectPayment(paymentId)).rejects.toMatchObject({
        status: 400,
        code: "Error_Invalid",
      });
    });

    it("rejects soft-deleted payment", async () => {
      const payment = makePayment({ deletedAt: new Date() });
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.rejectPayment(paymentId)).rejects.toMatchObject({
        status: 404,
        code: "Error_NotFound",
      });
    });

    it("preserves customer note on rejection (no overwrite)", async () => {
      const payment = makePayment();
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await svc.rejectPayment(paymentId);

      expect(tx.payment.updateMany).toHaveBeenCalledWith({
        where: { id: paymentId, status: PaymentStatus.PENDING, deletedAt: null },
        data: { status: PaymentStatus.FAILED },
      });
      const updateCall = tx.payment.updateMany.mock.calls[0][0];
      expect(updateCall.data).toEqual({ status: PaymentStatus.FAILED });
    });
  });

  describe("order locking", () => {
    it("acquires order lock inside transaction before payment update", async () => {
      const payment = makePayment();
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx = buildTx(payment);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
        approvedPaymentsTotal: 0,
        successfulRefundsTotal: 0,
      });
      (recalculateOrderPaymentStatus as jest.Mock).mockResolvedValue({
        paymentStatus: "PARTIALLY_PAID",
        approvedPaymentsTotal: 50,
        successfulRefundsTotal: 0,
      });
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await svc.approvePayment(paymentId, 50);

      expect(lockOrderForUpdate).toHaveBeenCalledWith(expect.anything(), orderId);
      expect(tx.payment.findUnique).toHaveBeenCalledWith({ where: { id: paymentId } });
      expect(tx.payment.updateMany).toHaveBeenCalled();
    });

    it("rejects when order lock returns null", async () => {
      const payment = makePayment();
      (findPaymentById as jest.Mock).mockResolvedValue(payment);
      const tx: any = {
        payment: { findUnique: jest.fn().mockResolvedValue(payment) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(null);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new AdminPaymentService();
      await expect(svc.approvePayment(paymentId, 50)).rejects.toMatchObject({
        status: 404,
        code: "Error_NotFound",
      });
    });
  });
});
