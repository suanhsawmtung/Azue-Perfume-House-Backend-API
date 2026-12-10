import { IdempotencyScope, IdempotencyStatus, Payment, PaymentMethod, PaymentStatus, Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { errorCode } from "../../config/error-code";
import { createError } from "../../utils/common";
import { ServiceResponseT } from "../../types/common";
import { lockOrderForUpdate } from "../order/order-locking";
import { findOrderRecordByCode } from "../order/order.helpers";
import { StorageService } from "../storage/storage.service";
import {
  createIdempotencyRecord,
  findIdempotencyRecord,
  completeIdempotencyRecord,
  hashIdempotencyPayload,
} from "../idempotency/idempotency.service";

export type SubmitCustomerPaymentParams = {
  orderCode: string;
  userId: number;
  image: string | null;
  imagePublicId: string | null;
  note?: string | null;
  idempotencyKey: string;
};

export class CustomerPaymentService {
  async submitPayment(params: SubmitCustomerPaymentParams): Promise<ServiceResponseT<Payment>> {
    const { orderCode, userId, image, imagePublicId, note, idempotencyKey } = params;

    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw createError({ message: "Idempotency-Key header is required.", status: 400, code: errorCode.invalid });
    }
    if (!image) {
      throw createError({ message: "Payment screenshot is required.", status: 400, code: errorCode.invalid });
    }

    const order = await findOrderRecordByCode(orderCode);
    if (!order || order.userId !== userId) {
      throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });
    }

    const payloadFingerprint = {
      orderCode,
      image,
      imagePublicId: imagePublicId ?? null,
      note: note ?? null,
    };

    const result = await prisma.$transaction(async (tx) => {
      const lockedOrder = await lockOrderForUpdate(tx, order.id);
      if (!lockedOrder) throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });

      if (lockedOrder.userId !== userId) throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });

      // Idempotency replay check before deadline/existing-pending checks so a
      // successful prior submission can be returned even after the deadline.
      const idempotencyRecord = await findIdempotencyRecord(tx, idempotencyKey, IdempotencyScope.PAYMENT_SUBMISSION);
      if (idempotencyRecord) {
        if (idempotencyRecord.requestHash !== hashIdempotencyPayload(payloadFingerprint)) {
          throw createError({ message: "Idempotency key reused with different payload.", status: 409, code: errorCode.invalid });
        }
        if (idempotencyRecord.resourceId) {
          const existingPayment = await tx.payment.findUnique({ where: { id: idempotencyRecord.resourceId } });
          if (existingPayment) {
            // Remove the newly uploaded duplicate object created by this retry.
            const identifier = imagePublicId || image;
            if (identifier) {
              try {
                await new StorageService().deleteFile(identifier, "order");
              } catch (error) {
                console.warn("R2 upload cleanup failed:", error);
              }
            }
            return existingPayment;
          }
        }
      }

      if (lockedOrder.source !== "CUSTOMER") throw createError({ message: "Order is not eligible for payment submission.", status: 400, code: errorCode.invalid });
      if (lockedOrder.status !== "PENDING" && lockedOrder.status !== "ACCEPTED") {
        throw createError({ message: "Order is not eligible for payment submission.", status: 400, code: errorCode.invalid });
      }

      const deadlineRows = await tx.$queryRaw<{ now: Date; deadline: Date | null }[]>`
        SELECT NOW() as "now", "paymentSubmissionDeadline" as "deadline"
        FROM "Order" WHERE "id" = ${lockedOrder.id}
      `;
      const now = deadlineRows[0]?.now ?? new Date();
      const deadline = deadlineRows[0]?.deadline ?? null;
      if (!deadline || now > deadline) {
        throw createError({ message: "Payment submission deadline has passed.", status: 400, code: errorCode.invalid });
      }

      const existingPending = await tx.payment.count({
        where: { orderId: lockedOrder.id, status: PaymentStatus.PENDING, deletedAt: null },
      });
      if (existingPending > 0) {
        throw createError({ message: "A pending payment already exists for this order.", status: 409, code: errorCode.invalid });
       }
       const newIdempotency = idempotencyRecord ?? await createIdempotencyRecord(tx, {
        key: idempotencyKey,
        scope: IdempotencyScope.PAYMENT_SUBMISSION,
        userId,
        requestPayload: payloadFingerprint,
      });

      const payment = await tx.payment.create({
        data: {
          order: { connect: { id: lockedOrder.id } },
          method: PaymentMethod.BANK_TRANSFER,
          amount: null,
          status: PaymentStatus.PENDING,
          note: note ?? null,
          image: image,
          imagePublicId: imagePublicId ?? null,
        },
      });

      await completeIdempotencyRecord(tx, newIdempotency.id, {
        resourceType: "Payment",
        resourceId: payment.id,
        responseJson: { id: payment.id, status: payment.status },
      });

      return payment;
    });

    return { success: true, data: result, message: "Payment submitted successfully." };
  }
}