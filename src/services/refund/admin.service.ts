import {
  Prisma,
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
  VoidRefundParams,
} from "../../types/refund";
import { createError } from "../../utils/common";
import { lockOrderForUpdate } from "../order/order-locking";
import { findOrderRecordByCode } from "../order/order.helpers";
import {
  getOrderFinancialTotals,
  recalculateOrderPaymentStatus,
} from "../payment/financial.helpers";
import {
  buildRefundWhereClause,
  findRefundById,
  findRefundByIdWithOrder,
  parseRefundQueryParams,
  refundListSelect,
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
        select: refundListSelect,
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
    const { orderCode, amount, reason, image, imagePublicId } = params;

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
          image: image ?? null,
          imagePublicId: imagePublicId ?? null,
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
    const { reason, image, imagePublicId, voidReason } = params;

    const existing = await findRefundById(id);
    if (!existing) {
      throw createError({
        message: "Refund not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    const data: Prisma.RefundUpdateInput = {
      reason: reason ?? null,
    };

    // Refund evidence image is immutable after creation. To correct image/amount, void and recreate.

    // Void reason can only be updated while the refund is VOIDED; ignore it otherwise.
    if (voidReason !== undefined && existing.status === RefundStatus.VOIDED) {
      data.voidReason = voidReason ?? null;
    }

    const refund = await updateRefundRecord(id, data);

    return {
      success: true,
      data: refund,
      message: "Refund updated successfully.",
    };
  }

  async deleteRefund(
    id: number,
    params: VoidRefundParams,
  ): Promise<ServiceResponseT<null>> {
    const { voidReason, voidById } = params;

    const existing = await findRefundByIdWithOrder(id);
    if (!existing) {
      throw createError({
        message: "Refund not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    await prisma.$transaction(async (tx) => {
      // Acquire the order lock before any status or financial decision.
      const lockedOrder = await lockOrderForUpdate(tx, existing.orderId);
      if (!lockedOrder) {
        throw createError({
          message: "Order not found.",
          status: 404,
          code: errorCode.notFound,
        });
      }

      // Re-read the refund inside the transaction after acquiring the lock.
      const currentRefund = await tx.refund.findUnique({
        where: { id },
      });
      if (!currentRefund || currentRefund.deletedAt !== null) {
        throw createError({
          message: "Refund not found.",
          status: 404,
          code: errorCode.notFound,
        });
      }
      if (currentRefund.orderId !== existing.orderId) {
        throw createError({
          message: "Refund does not belong to the expected order.",
          status: 400,
          code: errorCode.invalid,
        });
      }
      if (currentRefund.status !== RefundStatus.SUCCESS) {
        throw createError({
          message: "Only SUCCESS refunds can be voided.",
          status: 400,
          code: errorCode.invalid,
        });
      }

      // Validate the original refund amount. Never silently replace an
      // invalid amount with zero.
      const originalAmount = Number(currentRefund.amount);
      if (
        currentRefund.amount === null ||
        !Number.isFinite(originalAmount) ||
        originalAmount <= 0
      ) {
        throw createError({
          message: "A successful refund must have a valid positive amount.",
          status: 400,
          code: errorCode.invalid,
        });
      }

      // Conditional update prevents concurrent void requests from creating
      // duplicate reversals.
      const updatedCount = await tx.refund.updateMany({
        where: {
          id: currentRefund.id,
          status: RefundStatus.SUCCESS,
          deletedAt: null,
        },
        data: {
          status: RefundStatus.VOIDED,
          voidedAt: new Date(),
          voidedById: voidById,
          voidReason,
        },
      });
      if (updatedCount.count !== 1) {
        throw createError({
          message: "Refund is no longer voidable.",
          status: 409,
          code: errorCode.invalid,
        });
      }

      // Exactly one reversal ledger entry, linked to the same order.
      await tx.transaction.create({
        data: {
          type: TransactionType.REVERSAL,
          direction: TransactionDirection.IN,
          amount: originalAmount,
          source: `Refund Reversal: Order: ${existing.order.code}`,
          note: `Voided refund ${currentRefund.id}`,
          createdById: voidById,
        },
      });

      // Recalculate Order.paymentStatus using fresh transaction state and
      // the fresh order total from the locked row.
      await recalculateOrderPaymentStatus(
        tx,
        existing.orderId,
        Number(lockedOrder.totalPrice),
      );
    });

    return {
      success: true,
      data: null,
      message: "Refund deleted/voided successfully.",
    };
  }
}
