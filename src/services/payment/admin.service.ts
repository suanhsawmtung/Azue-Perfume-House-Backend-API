import {
  Payment,
  PaymentStatus,
  Prisma,
  TransactionDirection,
  TransactionType,
} from "@prisma/client";
import { errorCode } from "../../config/error-code";
import { prisma } from "../../lib/prisma";
import { ServiceResponseT } from "../../types/common";
import {
  CreatePaymentParams,
  ListPaymentResultT,
  ListPaymentsParams,
  ListPaymentT,
  UpdatePaymentParams,
  VoidPaymentParams,
} from "../../types/payment";
import { createError } from "../../utils/common";
import { lockOrderForUpdate } from "../order/order-locking";
import { findOrderRecordByCode } from "../order/order.helpers";
import {
  getOrderFinancialTotals,
  recalculateOrderPaymentStatus,
} from "./financial.helpers";
import {
  buildPaymentWhereClause,
  findPaymentById,
  parsePaymentQueryParams,
  paymentListSelect,
  updatePaymentRecord,
} from "./payment.helpers";
import { IAdminPaymentService } from "./payment.interface";

export class AdminPaymentService implements IAdminPaymentService {
  async listPayments(
    params: ListPaymentsParams,
  ): Promise<ServiceResponseT<ListPaymentResultT>> {
    const { pageSize, offset, search, method, status } =
      parsePaymentQueryParams(params);

    const where = buildPaymentWhereClause({
      ...(search && { search }),
      ...(method && { method }),
      ...(status && { status }),
    });

    const [items, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        select: paymentListSelect,
        orderBy: {
          createdAt: "desc",
        },
        take: pageSize,
        skip: offset,
      }),
      prisma.payment.count({ where }),
    ]);

    const totalPages = Math.ceil(total / pageSize);
    const currentPage = Math.floor(offset / pageSize) + 1;

    return {
      success: true,
      data: {
        items: items as ListPaymentT[],
        currentPage,
        totalPages,
        pageSize,
      },
      message: null,
    };
  }

  async getPaymentDetail(id: number): Promise<ServiceResponseT<ListPaymentT>> {
    const payment = await findPaymentById(id);

    if (!payment) {
      throw createError({
        message: "Payment not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    return {
      success: true,
      data: payment as ListPaymentT,
      message: null,
    };
  }

  async createPayment(
    params: CreatePaymentParams,
  ): Promise<ServiceResponseT<Payment>> {
    const { orderCode, method, amount, reference, note, paidAt, image, imagePublicId, createdById } =
      params;

    const order = await findOrderRecordByCode(orderCode);

    if (!order) {
      throw createError({
        message: `Order with code "${orderCode}" not found.`,
        status: 404,
        code: errorCode.notFound,
      });
    }

    const verifiedAmount = Number(amount);

    if (!Number.isFinite(verifiedAmount) || verifiedAmount <= 0) {
      throw createError({
        message: "Amount must be a positive number.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const payment = await prisma.$transaction(async (tx) => {
      const lockedOrder = await lockOrderForUpdate(tx, order.id);
      if (!lockedOrder) {
        throw createError({
          message: "Order not found.",
          status: 404,
          code: errorCode.notFound,
        });
      }

      const currentOrder = await tx.order.findUnique({
        where: { id: order.id },
      });
      if (!currentOrder) {
        throw createError({
          message: "Order not found.",
          status: 404,
          code: errorCode.notFound,
        });
      }

      const pendingPaymentCount = await tx.payment.count({
        where: {
          orderId: currentOrder.id,
          status: PaymentStatus.PENDING,
          deletedAt: null,
        },
      });
      if (pendingPaymentCount > 0) {
        throw createError({
          message: "There is a pending payment for this order.",
          status: 400,
          code: errorCode.invalid,
        });
      }

      const totals = await getOrderFinancialTotals(tx, currentOrder.id);
      const orderTotalPrice = Number(currentOrder.totalPrice);
      const remainingBalance = orderTotalPrice - totals.approvedPaymentsTotal;

      if (remainingBalance <= 0) {
        throw createError({
          message: "Already paid for this order completely.",
          status: 400,
          code: errorCode.invalid,
        });
      }

      if (verifiedAmount > remainingBalance) {
        throw createError({
          message: `Requested payment exceeds remaining balance of ${remainingBalance}.`,
          status: 400,
          code: errorCode.invalid,
        });
      }

      const newPayment = await tx.payment.create({
        data: {
          order: { connect: { id: currentOrder.id } },
          method,
          amount: verifiedAmount,
          status: PaymentStatus.SUCCESS,
          reference: reference ?? null,
          note: note ?? null,
          paidAt: paidAt ? new Date(paidAt) : null,
          image: image ?? null,
          imagePublicId: imagePublicId ?? null,
        },
      });

      await tx.transaction.create({
        data: {
          type: TransactionType.PAYMENT,
          direction: TransactionDirection.IN,
          amount: verifiedAmount,
          source: `Order: ${currentOrder.code}`,
          reference: reference ?? null,
          note: note ?? null,
          createdById,
        },
      });

      await recalculateOrderPaymentStatus(tx, currentOrder.id, orderTotalPrice);

      return newPayment;
    });

    return {
      success: true,
      data: payment,
      message: "Payment created successfully.",
    };
  }

  async updatePayment(
    id: number,
    params: UpdatePaymentParams,
  ): Promise<ServiceResponseT<Payment>> {
    const { reference, note, paidAt, method, image, imagePublicId, voidReason } =
      params;

    const existing = await findPaymentById(id);
    if (!existing) {
      throw createError({
        message: "Payment not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    const data: Prisma.PaymentUpdateInput = {};

    if (reference !== undefined) {
      data.reference = reference ?? null;
    }

    if (note !== undefined) {
      data.note = note ?? null;
    }

    if (paidAt !== undefined) {
      data.paidAt = paidAt ? new Date(paidAt) : null;
    }

    if (method !== undefined) {
      data.method = method;
    }

    // Payment proof image is immutable after creation. To correct image/amount, void and recreate.

    // Void reason can only be updated while the payment is VOIDED; ignore it otherwise.
    if (voidReason !== undefined && existing.status === PaymentStatus.VOIDED) {
      data.voidReason = voidReason ?? null;
    }

    const payment = await updatePaymentRecord(id, data);

    return {
      success: true,
      data: payment,
      message: "Payment updated successfully.",
    };
  }

  async approvePayment(
    id: number,
    amount?: number,
  ): Promise<ServiceResponseT<Payment>> {
    return this.verifyPaymentInternal(id, PaymentStatus.SUCCESS, amount);
  }

  async rejectPayment(id: number): Promise<ServiceResponseT<Payment>> {
    return this.verifyPaymentInternal(id, PaymentStatus.FAILED);
  }

  async voidPayment(
    id: number,
    params: VoidPaymentParams,
  ): Promise<ServiceResponseT<null>> {
    const { voidReason, voidById } = params;

    const existing = await findPaymentById(id);
    if (!existing) {
      throw createError({
        message: "Payment not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    const payment = await prisma.$transaction(async (tx) => {
      const lockedOrder = await lockOrderForUpdate(tx, existing.orderId);
      if (!lockedOrder) {
        throw createError({
          message: "Order not found.",
          status: 404,
          code: errorCode.notFound,
        });
      }

      const currentPayment = await tx.payment.findUnique({
        where: { id },
      });
      if (!currentPayment || currentPayment.deletedAt !== null) {
        throw createError({
          message: "Payment not found.",
          status: 404,
          code: errorCode.notFound,
        });
      }
      if (currentPayment.orderId !== existing.orderId) {
        throw createError({
          message: "Payment does not belong to the expected order.",
          status: 400,
          code: errorCode.invalid,
        });
      }
      if (currentPayment.status !== PaymentStatus.SUCCESS) {
        throw createError({
          message: "Only SUCCESS payments can be voided.",
          status: 400,
          code: errorCode.invalid,
        });
      }

      const originalAmount = Number(currentPayment.amount);
      if (
        currentPayment.amount === null ||
        !Number.isFinite(originalAmount) ||
        originalAmount <= 0
      ) {
        throw createError({
          message: "A successful payment must have a valid positive amount.",
          status: 400,
          code: errorCode.invalid,
        });
      }

      const updatedCount = await tx.payment.updateMany({
        where: {
          id: currentPayment.id,
          status: PaymentStatus.SUCCESS,
          deletedAt: null,
        },
        data: {
          status: PaymentStatus.VOIDED,
          voidedAt: new Date(),
          voidedById: voidById,
          voidReason,
        },
      });
      if (updatedCount.count !== 1) {
        throw createError({
          message: "Payment is no longer voidable.",
          status: 409,
          code: errorCode.invalid,
        });
      }

      await tx.transaction.create({
        data: {
          type: TransactionType.REVERSAL,
          direction: TransactionDirection.OUT,
          amount: originalAmount,
          source: `Payment Reversal: Order: ${existing.order.code}`,
          reference: currentPayment.reference,
          note: `Voided payment ${currentPayment.id}`,
          createdById: voidById,
        },
      });

      await recalculateOrderPaymentStatus(
        tx,
        existing.orderId,
        Number(lockedOrder.totalPrice),
      );

      const updated = await tx.payment.findUnique({ where: { id } });
      if (!updated) {
        throw createError({
          message: "Payment not found after update.",
          status: 500,
          code: errorCode.invalid,
        });
      }
      return updated;
    });

    return {
      success: true,
      data: null,
      message: "Payment voided successfully.",
    };
  }

  private async verifyPaymentInternal(
    id: number,
    status: PaymentStatus,
    amount?: number,
  ): Promise<ServiceResponseT<Payment>> {
    // Load payment outside the transaction only to identify its order for locking.
    const existing = await findPaymentById(id);
    if (!existing) {
      throw createError({
        message: "Payment not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    const verifiedAmount = amount !== undefined ? Number(amount) : undefined;

    // Validate amount before the transaction for approval (input validation, no DB dependency).
    if (status === PaymentStatus.SUCCESS) {
      if (
        !verifiedAmount ||
        !Number.isFinite(verifiedAmount) ||
        verifiedAmount <= 0
      ) {
        throw createError({
          message: "A verified amount is required before approving a payment.",
          status: 400,
          code: errorCode.invalid,
        });
      }
    }

    const payment = await prisma.$transaction(async (tx) => {
      // Lock the order row to serialize with customer edit/delete and other admin operations.
      const lockedOrder = await lockOrderForUpdate(tx, existing.orderId);
      if (!lockedOrder) {
        throw createError({
          message: "Order not found.",
          status: 404,
          code: errorCode.notFound,
        });
      }

      // Re-read the payment inside the transaction under the order lock.
      const currentPayment = await tx.payment.findUnique({
        where: { id },
      });
      if (!currentPayment || currentPayment.deletedAt !== null) {
        throw createError({
          message: "Payment not found.",
          status: 404,
          code: errorCode.notFound,
        });
      }
      if (currentPayment.orderId !== existing.orderId) {
        throw createError({
          message: "Payment does not belong to the expected order.",
          status: 400,
          code: errorCode.invalid,
        });
      }
      if (currentPayment.status !== PaymentStatus.PENDING) {
        throw createError({
          message: "Only PENDING payments can be verified.",
          status: 400,
          code: errorCode.invalid,
        });
      }

      if (status === PaymentStatus.SUCCESS) {
        // Calculate remaining payable balance using fresh database state inside the transaction.
        const totals = await getOrderFinancialTotals(tx, existing.orderId);
        const orderTotalPrice = Number(lockedOrder.totalPrice);
        const remainingBalance = orderTotalPrice - totals.approvedPaymentsTotal;

        if (verifiedAmount! > remainingBalance) {
          throw createError({
            message: `Approved amount exceeds remaining balance of ${remainingBalance}.`,
            status: 400,
            code: errorCode.invalid,
          });
        }

        // Conditional transition: only PENDING -> SUCCESS.
        const updatedCount = await tx.payment.updateMany({
          where: {
            id: currentPayment.id,
            status: PaymentStatus.PENDING,
            deletedAt: null,
          },
          data: { status: PaymentStatus.SUCCESS, amount: verifiedAmount! },
        });
        if (updatedCount.count !== 1) {
          throw createError({
            message: "Payment is no longer pending.",
            status: 409,
            code: errorCode.invalid,
          });
        }

        // Create exactly one ledger entry inside the same transaction.
        await tx.transaction.create({
          data: {
            type: TransactionType.PAYMENT,
            direction: TransactionDirection.IN,
            amount: verifiedAmount!,
            source: `Order: ${existing.order.code}`,
            reference: currentPayment.reference,
            note: currentPayment.note,
          },
        });

        // Recalculate order payment status using updated database state.
        await recalculateOrderPaymentStatus(
          tx,
          existing.orderId,
          orderTotalPrice,
        );
      } else {
        // Conditional transition: only PENDING -> FAILED.
        const updatedCount = await tx.payment.updateMany({
          where: {
            id: currentPayment.id,
            status: PaymentStatus.PENDING,
            deletedAt: null,
          },
          data: { status: PaymentStatus.FAILED },
        });
        if (updatedCount.count !== 1) {
          throw createError({
            message: "Payment is no longer pending.",
            status: 409,
            code: errorCode.invalid,
          });
        }
      }

      const updated = await tx.payment.findUnique({ where: { id } });
      if (!updated) {
        throw createError({
          message: "Payment not found after update.",
          status: 500,
          code: errorCode.invalid,
        });
      }
      return updated;
    });

    return {
      success: true,
      data: payment,
      message: `Payment ${status === PaymentStatus.SUCCESS ? "approved" : "rejected"} successfully.`,
    };
  }
}
