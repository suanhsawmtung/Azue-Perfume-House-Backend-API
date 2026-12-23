import { PaymentMethod, PaymentStatus, TransactionDirection, TransactionType } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));
jest.mock("../../../src/services/order/order.helpers", () => ({
  findOrderRecordByCode: jest.fn(),
}));
jest.mock("../../../src/services/order/order-locking", () => ({
  lockOrderForUpdate: jest.fn(),
}));
jest.mock("../../../src/services/payment/payment.helpers", () => ({
  findPaymentById: jest.fn(),
}));
jest.mock("../../../src/services/payment/financial.helpers", () => ({
  getOrderFinancialTotals: jest.fn(),
  recalculateOrderPaymentStatus: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { findOrderRecordByCode } from "../../../src/services/order/order.helpers";
import { lockOrderForUpdate } from "../../../src/services/order/order-locking";
import { findPaymentById } from "../../../src/services/payment/payment.helpers";
import {
  getOrderFinancialTotals,
  recalculateOrderPaymentStatus,
} from "../../../src/services/payment/financial.helpers";
import { AdminPaymentService } from "../../../src/services/payment/admin.service";

const orderId = 7;
const orderCode = "AZUE-7";
const paymentId = 99;
const adminUserId = 1;

const existingOrder = {
  id: orderId,
  code: orderCode,
  totalPrice: 100.0,
  source: "CUSTOMER",
  status: "PENDING",
  userId: 2,
};

const lockedOrder = {
  id: orderId,
  status: "PENDING",
  source: "CUSTOMER",
  totalPrice: 100.0,
  userId: 2,
  updatedAt: new Date(),
};

const makePendingPayment = (overrides: Record<string, unknown> = {}) => ({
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
    code: orderCode,
    totalPrice: 100.0,
    source: "CUSTOMER",
  },
  ...overrides,
});

const makeSuccessPayment = (overrides: Record<string, unknown> = {}) => ({
  id: paymentId,
  orderId,
  method: PaymentMethod.BANK_TRANSFER,
  amount: 50.0,
  status: PaymentStatus.SUCCESS,
  reference: "ref-1",
  note: "customer note",
  image: "proof.jpg",
  imagePublicId: "proof-pid",
  paidAt: new Date(),
  voidedAt: null,
  voidedById: null,
  voidReason: null,
  deletedAt: null,
  order: {
    id: orderId,
    code: orderCode,
    totalPrice: 100.0,
    source: "CUSTOMER",
  },
  ...overrides,
});

function buildCreateTx(overrides: Record<string, any> = {}): any {
  return {
    payment: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({ id: paymentId, status: PaymentStatus.SUCCESS, amount: 50 }),
      ...overrides.payment,
    },
    transaction: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    order: {
      findUnique: jest.fn().mockResolvedValue(existingOrder),
      update: jest.fn().mockResolvedValue({ id: orderId }),
      ...overrides.order,
    },
    ...overrides.top,
  };
}

function buildVoidTx(overrides: Record<string, any> = {}): any {
  return {
    payment: {
      findUnique: jest.fn().mockResolvedValue(makeSuccessPayment()),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      ...overrides.payment,
    },
    transaction: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    order: { update: jest.fn().mockResolvedValue({ id: orderId }) },
    ...overrides.top,
  };
}

describe("admin manual payment creation", () => {
  beforeEach(() => jest.clearAllMocks());

  it("creates a valid manual SUCCESS payment with ledger entry", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const tx = buildCreateTx();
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
    const res = await svc.createPayment({
      orderCode,
      method: PaymentMethod.BANK_TRANSFER,
      amount: 50,
      reference: "ref-1",
      note: "Manual cash payment",
      createdById: adminUserId,
    });

    expect(res.success).toBe(true);
    expect(res.data.status).toBe(PaymentStatus.SUCCESS);
    expect(res.data.amount).toBe(50);
    expect(tx.payment.create).toHaveBeenCalledWith({
      data: {
        order: { connect: { id: orderId } },
        method: PaymentMethod.BANK_TRANSFER,
        amount: 50,
        status: PaymentStatus.SUCCESS,
        reference: "ref-1",
        note: "Manual cash payment",
        paidAt: null,
        image: null,
        imagePublicId: null,
      },
    });
    expect(tx.transaction.create).toHaveBeenCalledWith({
      data: {
        type: TransactionType.PAYMENT,
        direction: TransactionDirection.IN,
        amount: 50,
        source: `Order: ${orderCode}`,
        reference: "ref-1",
        note: "Manual cash payment",
        createdById: adminUserId,
      },
    });
    expect(recalculateOrderPaymentStatus).toHaveBeenCalledWith(tx, orderId, 100.0);
  });

  it("persists image and imagePublicId when provided on create", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const tx = buildCreateTx();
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
    await svc.createPayment({
      orderCode,
      method: PaymentMethod.CARD,
      amount: 50,
      image: "payment-proof.jpg",
      imagePublicId: "payment-pid",
      createdById: adminUserId,
    });

    expect(tx.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        image: "payment-proof.jpg",
        imagePublicId: "payment-pid",
      }),
    });
  });

  it("rejects amount greater than remaining balance", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const tx = buildCreateTx();
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
      approvedPaymentsTotal: 0,
      successfulRefundsTotal: 0,
    });
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.createPayment({
        orderCode,
        method: PaymentMethod.BANK_TRANSFER,
        amount: 150,
        createdById: adminUserId,
      })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });

    expect(tx.payment.create).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it("rejects zero amount", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const svc = new AdminPaymentService();
    await expect(
      svc.createPayment({
        orderCode,
        method: PaymentMethod.BANK_TRANSFER,
        amount: 0,
        createdById: adminUserId,
      })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });
  });

  it("rejects negative amount", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const svc = new AdminPaymentService();
    await expect(
      svc.createPayment({
        orderCode,
        method: PaymentMethod.BANK_TRANSFER,
        amount: -10,
        createdById: adminUserId,
      })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });
  });

  it("rejects when order does not exist", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(null);
    const svc = new AdminPaymentService();
    await expect(
      svc.createPayment({
        orderCode,
        method: PaymentMethod.BANK_TRANSFER,
        amount: 50,
        createdById: adminUserId,
      })
    ).rejects.toMatchObject({ status: 404, code: "Error_NotFound" });
  });

  it("rejects when a PENDING payment already exists", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const tx = buildCreateTx({ payment: { count: jest.fn().mockResolvedValue(1) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.createPayment({
        orderCode,
        method: PaymentMethod.BANK_TRANSFER,
        amount: 50,
        createdById: adminUserId,
      })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });

    expect(tx.payment.create).not.toHaveBeenCalled();
  });

  it("rejects when remaining balance is zero (fully paid)", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const tx = buildCreateTx();
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
      approvedPaymentsTotal: 100.0,
      successfulRefundsTotal: 0,
    });
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.createPayment({
        orderCode,
        method: PaymentMethod.BANK_TRANSFER,
        amount: 10,
        createdById: adminUserId,
      })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });

    expect(tx.payment.create).not.toHaveBeenCalled();
  });

  it("concurrent manual payments cannot collectively exceed remaining balance", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const tx = buildCreateTx();
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (getOrderFinancialTotals as jest.Mock).mockResolvedValue({
      approvedPaymentsTotal: 90,
      successfulRefundsTotal: 0,
    });
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.createPayment({
        orderCode,
        method: PaymentMethod.BANK_TRANSFER,
        amount: 20,
        createdById: adminUserId,
      })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });

    expect(tx.payment.create).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it("acquires order lock before creating payment", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(existingOrder);
    const tx = buildCreateTx();
    const lockMock = (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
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
    await svc.createPayment({
      orderCode,
      method: PaymentMethod.BANK_TRANSFER,
      amount: 50,
      createdById: adminUserId,
    });

    expect(lockMock).toHaveBeenCalledWith(expect.anything(), orderId);
    expect(tx.payment.count).toHaveBeenCalledWith({
      where: { orderId: orderId, status: PaymentStatus.PENDING, deletedAt: null },
    });
  });
});

describe("admin payment void", () => {
  beforeEach(() => jest.clearAllMocks());

  it("voids a SUCCESS payment successfully with audit fields", async () => {
    const payment = makeSuccessPayment();
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValueOnce(payment).mockResolvedValueOnce({ ...payment, status: PaymentStatus.VOIDED }) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (recalculateOrderPaymentStatus as jest.Mock).mockResolvedValue({
      paymentStatus: "UNPAID",
      approvedPaymentsTotal: 0,
      successfulRefundsTotal: 0,
    });
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    const res = await svc.voidPayment(paymentId, {
      voidReason: "Customer cancelled order",
      voidById: adminUserId,
    });

    expect(res.success).toBe(true);
    expect(res.data).toBeNull();
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: { id: paymentId, status: PaymentStatus.SUCCESS, deletedAt: null },
      data: {
        status: PaymentStatus.VOIDED,
        voidedAt: expect.any(Date),
        voidedById: adminUserId,
        voidReason: "Customer cancelled order",
      },
    });
    expect(tx.transaction.create).toHaveBeenCalledWith({
      data: {
        type: TransactionType.REVERSAL,
        direction: TransactionDirection.OUT,
        amount: 50,
        source: `Payment Reversal: Order: ${orderCode}`,
        reference: "ref-1",
        note: `Voided payment ${paymentId}`,
        createdById: adminUserId,
      },
    });
    expect(recalculateOrderPaymentStatus).toHaveBeenCalledWith(tx, orderId, 100.0);
  });

  it("rejects voiding a PENDING payment", async () => {
    const payment = makePendingPayment({ status: PaymentStatus.PENDING });
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(payment) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.voidPayment(paymentId, { voidReason: "Test", voidById: adminUserId })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });
  });

  it("rejects voiding a FAILED payment", async () => {
    const payment = makeSuccessPayment({ status: PaymentStatus.FAILED, amount: 0 });
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(payment) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.voidPayment(paymentId, { voidReason: "Test", voidById: adminUserId })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });
  });

  it("rejects voiding an already VOIDED payment", async () => {
    const payment = makeSuccessPayment({ status: PaymentStatus.VOIDED });
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(payment) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.voidPayment(paymentId, { voidReason: "Test", voidById: adminUserId })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });
  });

  it.each([
    ["null", null],
    ["zero", 0],
    ["negative", -10],
  ])("rejects voiding a SUCCESS payment with a %s amount", async (_label, amount) => {
    const payment = makeSuccessPayment({ amount });
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(payment) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.voidPayment(paymentId, { voidReason: "Test", voidById: adminUserId })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });

    expect(tx.payment.updateMany).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it("rejects voiding a soft-deleted payment", async () => {
    const payment = makeSuccessPayment({ deletedAt: new Date() });
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(payment) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.voidPayment(paymentId, { voidReason: "Test", voidById: adminUserId })
    ).rejects.toMatchObject({ status: 404, code: "Error_NotFound" });
  });

  it("concurrent void attempts create only one reversal", async () => {
    const payment = makeSuccessPayment();
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx1 = buildVoidTx({ payment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (recalculateOrderPaymentStatus as jest.Mock).mockResolvedValue({
      paymentStatus: "UNPAID",
      approvedPaymentsTotal: 0,
      successfulRefundsTotal: 0,
    });
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx1));

    const svc = new AdminPaymentService();
    const res1 = await svc.voidPayment(paymentId, {
      voidReason: "First void",
      voidById: adminUserId,
    });
    expect(res1.success).toBe(true);

    const voidedPayment = makeSuccessPayment({ status: PaymentStatus.VOIDED });
    (findPaymentById as jest.Mock).mockResolvedValue(voidedPayment);
    const tx2 = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(voidedPayment) } });
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx2));

    await expect(
      svc.voidPayment(paymentId, { voidReason: "Second void", voidById: adminUserId })
    ).rejects.toMatchObject({ status: 400, code: "Error_Invalid" });

    expect(tx1.transaction.create).toHaveBeenCalledTimes(1);
  });

  it("rejects void when order lock returns null", async () => {
    const payment = makeSuccessPayment();
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(payment) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(null);
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await expect(
      svc.voidPayment(paymentId, { voidReason: "Test", voidById: adminUserId })
    ).rejects.toMatchObject({ status: 404, code: "Error_NotFound" });
  });

  it("preserves payment evidence and note on void (no overwrite)", async () => {
    const payment = makeSuccessPayment({ note: "Original customer note", image: "proof.jpg" });
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(payment) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (recalculateOrderPaymentStatus as jest.Mock).mockResolvedValue({
      paymentStatus: "UNPAID",
      approvedPaymentsTotal: 0,
      successfulRefundsTotal: 0,
    });
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await svc.voidPayment(paymentId, {
      voidReason: "Customer requested cancellation",
      voidById: adminUserId,
    });

    const updateCall = tx.payment.updateMany.mock.calls[0][0];
    expect(updateCall.data.voidReason).toBe("Customer requested cancellation");
    expect(updateCall.data.voidedById).toBe(adminUserId);
    expect(updateCall.data.status).toBe(PaymentStatus.VOIDED);
    expect(updateCall.data.note).toBeUndefined();
  });

  it("recalculates order payment status after void", async () => {
    const payment = makeSuccessPayment();
    (findPaymentById as jest.Mock).mockResolvedValue(payment);
    const tx = buildVoidTx({ payment: { findUnique: jest.fn().mockResolvedValue(payment) } });
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (recalculateOrderPaymentStatus as jest.Mock).mockResolvedValue({
      paymentStatus: "UNPAID",
      approvedPaymentsTotal: 0,
      successfulRefundsTotal: 0,
    });
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new AdminPaymentService();
    await svc.voidPayment(paymentId, {
      voidReason: "Test void",
      voidById: adminUserId,
    });

    expect(recalculateOrderPaymentStatus).toHaveBeenCalledWith(tx, orderId, 100.0);
  });
});
