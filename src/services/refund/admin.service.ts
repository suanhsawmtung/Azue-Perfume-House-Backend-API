import {
  PaymentStatus,
  Refund,
  RefundStatus,
  TransactionDirection,
  TransactionType,
} from "@prisma/client";
import { errorCode } from "../../config/error-code";
import { prisma } from "../../lib/prisma";
import { ServiceResponseT } from "../../types/common";
import {
  CreateRefundParams,
  ListRefundResultT,
  ListRefundsParams,
  ListRefundT,
  UpdateRefundParams,
} from "../../types/refund";
import { createError } from "../../utils/common";
import {
  calculateOrderPaymentStatus,
  findOrderRecordByCode,
} from "../order/order.helpers";
import { lockOrderForUpdate } from "../order/order-locking";
import {
  getOrderFinancialTotals,
  recalculateOrderPaymentStatus,
} from "../payment/financial.helpers";
import {
  buildRefundWhereClause,
  findRefundById,
  findRefundByIdWithOrder,
  parseRefundQueryParams,
  updateRefundRecord,
} from "./refund.helpers";
import { IAdminRefundService } from "./refund.interface";

export class AdminRefundService implements IAdminRefundService {
  async listRefunds(
    params: ListRefundsParams,
  ): Promise<ServiceResponseT<ListRefundResultT>> {
    const { pageSize, offset, search, status } = parseRefundQueryParams(params);

    const where = buildRefundWhereClause({
      ...(search && { search }),
      ...(status && { status }),
    });

    const [items, total] = await Promise.all([
      prisma.refund.findMany({
        where,
        include: {
          order: {
            select: {
              id: true,
              code: true,
            },
          },
        },
        orderBy: {
          createdAt: "desc",
        },
        take: pageSize,
        skip: offset,
      }),
      prisma.refund.count({ where }),
    ]);

    const totalPages = Math.ceil(total / pageSize);
    const currentPage = Math.floor(offset / pageSize) + 1;

    return {
      success: true,
      data: {
        items: items as ListRefundT[],
        currentPage,
        totalPages,
        pageSize,
      },
      message: null,
    };
  }

  async getRefundDetail(id: number): Promise<ServiceResponseT<ListRefundT>> {
    const refund = await findRefundByIdWithOrder(id);

    if (!refund) {
      throw createError({
        message: "Refund not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    return {
      success: true,
      data: refund as ListRefundT,
      message: null,
    };
  }

  async createRefund(
    params: CreateRefundParams,
    createdById: number,
  ): Promise<ServiceResponseT<Refund>> {
    const { orderCode, amount, reason } = params;

    // Normalize the amount exactly once (express-validator allows numeric
    // strings such as "40" and "40.50"). Reject null/undefined before conversion.
    if (amount === null || amount === undefined) {
      throw createError({
        message: "Amount must be a positive number.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const normalizedAmount = Number(amount);

    // Validate the normalized value.
    if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
      throw createError({
        message: "Amount must be a positive number.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const order = await findOrderRecordByCode(orderCode);

    if (!order) {
      throw createError({
        message: `Order with code '${orderCode}' not found.`,
        status: 404,
        code: errorCode.notFound,
      });
    }

    const refund = await prisma.$transaction(async (tx) => {
      // Acquire the order lock before any balance-related decision.
      const lockedOrder = await lockOrderForUpdate(tx, order.id);
      if (!lockedOrder) {
        throw createError({
          message: "Order not found or already deleted.",
          status: 404,
          code: errorCode.notFound,
        });
      }

      // Re-read the order after acquiring the lock (fresh totalPrice).
      const freshOrder = await tx.order.findUnique({
        where: { id: order.id },
      });
      if (!freshOrder) {
        throw createError({
          message: "Order not found or already deleted.",
          status: 404,
          code: errorCode.notFound,
        });
      }

      // Re-read all relevant financial totals inside the transaction.
      const totals = await getOrderFinancialTotals(tx, order.id);

      // Calculate the refundable balance from fresh database state.
      const remainingRefundableBalance =
        totals.approvedPaymentsTotal - totals.successfulRefundsTotal;

      // Validate the refund amount against that balance.
      if (remainingRefundableBalance <= 0) {
        throw createError({
          message: "Already fully refunded for this order.",
          status: 400,
          code: errorCode.invalid,
        });
      }

      if (normalizedAmount > remainingRefundableBalance) {
        throw createError({
          message: `The requested refund amount exceeds the remaining refundable balance of ${remainingRefundableBalance}.`,
          status: 400,
          code: errorCode.invalid,
        });
      }

      // Create the Refund with status: SUCCESS (preserving current API behavior).
      const newRefund = await tx.refund.create({
        data: {
          order: { connect: { id: order.id } },
          amount: normalizedAmount,
          reason: reason ?? null,
          status: RefundStatus.SUCCESS,
        },
      });

      // Create the corresponding REFUND / OUT Transaction.
      await tx.transaction.create({
        data: {
          type: TransactionType.REFUND,
          direction: TransactionDirection.OUT,
          amount: normalizedAmount,
          source: `Order: ${order.code}`,
          note: reason ?? null,
          createdById,
        },
      });

      // Recalculate Order.paymentStatus using fresh transaction state.
      await recalculateOrderPaymentStatus(
        tx,
        order.id,
        Number(freshOrder.totalPrice),
      );

      return newRefund;
    });

    return {
      success: true,
      data: refund,
      message: "Refund created successfully.",
    };
  }

  async updateRefund(
    id: number,
    params: UpdateRefundParams,
  ): Promise<ServiceResponseT<Refund>> {
    const { reason } = params;

    const existing = await findRefundById(id);
    if (!existing) {
      throw createError({
        message: "Refund not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    const refund = await updateRefundRecord(id, {
      reason: reason ?? null,
    });

    return {
      success: true,
      data: refund,
      message: "Refund updated successfully.",
    };
  }

  async deleteRefund(id: number): Promise<ServiceResponseT<null>> {
    const existing = await findRefundByIdWithOrder(id);
    if (!existing) {
      throw createError({
        message: "Refund not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    if (existing.status === RefundStatus.VOIDED) {
      throw createError({
        message: "This refund is already voided.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    await prisma.$transaction(async (tx) => {
      await tx.refund.update({
        where: { id },
        data: { status: RefundStatus.VOIDED },
      });

      await tx.transaction.create({
        data: {
          type: TransactionType.REVERSAL,
          direction: TransactionDirection.IN,
          amount: existing.amount,
          source: `Refund Reversal: Order: ${existing.order.code}`,
          note: `Voided refund ${existing.id}`,
        },
      });

      const [totalPaid, totalRefunded] = await Promise.all([
        tx.payment.aggregate({
          where: {
            orderId: existing.orderId,
            status: PaymentStatus.SUCCESS,
            deletedAt: null,
          },
          _sum: { amount: true },
        }),
        tx.refund.aggregate({
          where: {
            orderId: existing.orderId,
            status: RefundStatus.SUCCESS,
            deletedAt: null,
          },
          _sum: { amount: true },
        }),
      ]);

      const newStatus = calculateOrderPaymentStatus(
        Number(existing.order.totalPrice),
        Number(totalPaid._sum.amount || 0),
        Number(totalRefunded._sum.amount || 0),
      );

      await tx.order.update({
        where: { id: existing.orderId },
        data: { paymentStatus: newStatus },
      });
    });

    return {
      success: true,
      data: null,
      message: "Refund deleted/voided successfully.",
    };
  }
}
