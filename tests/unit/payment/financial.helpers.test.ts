import { PaymentStatus, RefundStatus, OrderPaymentStatus } from "@prisma/client";
import {
  calculateFinancialTotals,
  calculateOrderPaymentStatus,
} from "../../../src/services/payment/financial.helpers";

describe("payment and refund totals", () => {
  it("counts only successful, non-deleted records and treats pending amounts as nullable", () => {
    expect(calculateFinancialTotals({
      payments: [
        { amount: 50, status: PaymentStatus.SUCCESS, deletedAt: null },
        { amount: null, status: PaymentStatus.PENDING, deletedAt: null },
        { amount: 25, status: PaymentStatus.SUCCESS, deletedAt: new Date() },
      ],
      refunds: [
        { amount: 10, status: RefundStatus.SUCCESS, deletedAt: null },
        { amount: 5, status: RefundStatus.PENDING, deletedAt: null },
      ],
    })).toEqual({ approvedPaymentsTotal: 50, successfulRefundsTotal: 10 });
  });

  it.each([
    [100, 0, 0, OrderPaymentStatus.UNPAID],
    [100, 40, 0, OrderPaymentStatus.PARTIALLY_PAID],
    [100, 100, 0, OrderPaymentStatus.PAID],
    [100, 100, 20, OrderPaymentStatus.PARTIALLY_REFUNDED],
    [100, 100, 100, OrderPaymentStatus.REFUNDED],
  ])("calculates payment status for %p/%p/%p", (total, paid, refunded, expected) => {
    expect(calculateOrderPaymentStatus(total, paid, refunded)).toBe(expected);
  });
});
