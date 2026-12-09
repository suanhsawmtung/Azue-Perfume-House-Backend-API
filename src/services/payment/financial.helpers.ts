import { OrderPaymentStatus, PaymentStatus, Prisma, RefundStatus } from "@prisma/client";

export type FinancialTotals = {
  approvedPaymentsTotal: number;
  successfulRefundsTotal: number;
};

const sumAmounts = (values: { amount: unknown; status: string; deletedAt: Date | null }[], status: string) =>
  values
    .filter((value) => value.status === status && !value.deletedAt)
    .reduce((total, value) => total + Number(value.amount ?? 0), 0);

export const calculateFinancialTotals = (input: {
  payments: { amount: unknown; status: PaymentStatus; deletedAt: Date | null }[];
  refunds: { amount: unknown; status: RefundStatus; deletedAt: Date | null }[];
}): FinancialTotals => ({
  approvedPaymentsTotal: sumAmounts(input.payments, PaymentStatus.SUCCESS),
  successfulRefundsTotal: sumAmounts(input.refunds, RefundStatus.SUCCESS),
});

export const calculateOrderPaymentStatus = (
  totalPrice: number,
  approvedPaymentsTotal: number,
  successfulRefundsTotal: number,
): OrderPaymentStatus => {
  if (successfulRefundsTotal > 0) {
    return successfulRefundsTotal >= approvedPaymentsTotal
      ? OrderPaymentStatus.REFUNDED
      : OrderPaymentStatus.PARTIALLY_REFUNDED;
  }
  if (approvedPaymentsTotal >= totalPrice) return OrderPaymentStatus.PAID;
  if (approvedPaymentsTotal > 0) return OrderPaymentStatus.PARTIALLY_PAID;
  return OrderPaymentStatus.UNPAID;
};

export const getOrderFinancialTotals = async (
  tx: Prisma.TransactionClient,
  orderId: number,
): Promise<FinancialTotals> => {
  const [payments, refunds] = await Promise.all([
    tx.payment.findMany({ where: { orderId }, select: { amount: true, status: true, deletedAt: true } }),
    tx.refund.findMany({ where: { orderId }, select: { amount: true, status: true, deletedAt: true } }),
  ]);
  return calculateFinancialTotals({ payments, refunds });
};

export const recalculateOrderPaymentStatus = async (
  tx: Prisma.TransactionClient,
  orderId: number,
  totalPrice: number,
) => {
  const totals = await getOrderFinancialTotals(tx, orderId);
  const paymentStatus = calculateOrderPaymentStatus(
    totalPrice,
    totals.approvedPaymentsTotal,
    totals.successfulRefundsTotal,
  );
  await tx.order.update({ where: { id: orderId }, data: { paymentStatus } });
  return { ...totals, paymentStatus };
};
