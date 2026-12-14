import { IdempotencyScope, IdempotencyStatus, OrderSource, OrderStatus, Payment, PaymentMethod, PaymentStatus, Prisma } from "@prisma/client";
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
  imageContentHash: string | null;
  note?: string | null;
  idempotencyKey: string;
};

export type EditCustomerPaymentParams = {
  orderCode: string;
  userId: number;
  image: string | null;
  imagePublicId: string | null;
  note?: string | null;
};

export type DeleteCustomerPaymentParams = {
  orderCode: string;
  userId: number;
};

export const normalizeCustomerPaymentNote = (note?: string | null): string | null => {
  if (note == null) return null;
  const trimmed = note.trim();
  return trimmed ? trimmed : null;
};

export const buildCustomerPaymentFingerprint = (params: {
  orderCode: string;
  imageContentHash: string | null;
  note?: string | null;
}) => ({
  orderCode: params.orderCode,
  imageContentHash: params.imageContentHash?.toLowerCase() ?? null,
  note: normalizeCustomerPaymentNote(params.note),
});

const deleteDuplicateUpload = async (
  retryIdentifier: string | null,
  originalPayment: Pick<Payment, "image" | "imagePublicId"> | null,
) => {
  if (!retryIdentifier) return;
  if (
    retryIdentifier === originalPayment?.imagePublicId ||
    retryIdentifier === originalPayment?.image
  ) {
    return;
  }
  try {
    await new StorageService().deleteFile(retryIdentifier, "order");
  } catch (error) {
    console.warn("R2 upload cleanup failed:", error);
  }
};

export class CustomerPaymentService {
  async submitPayment(params: SubmitCustomerPaymentParams): Promise<ServiceResponseT<Payment>> {
    const { orderCode, userId, image, imagePublicId, imageContentHash, note, idempotencyKey } = params;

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

    if (!imageContentHash || !/^[0-9a-f]{64}$/i.test(imageContentHash)) {
      throw createError({ message: "Payment screenshot content hash is required.", status: 400, code: errorCode.invalid });
    }

    const normalizedNote = normalizeCustomerPaymentNote(note);

    const payloadFingerprint = buildCustomerPaymentFingerprint({
      orderCode,
      imageContentHash,
      note: normalizedNote,
    });

    const result = await prisma.$transaction(async (tx) => {
      const lockedOrder = await lockOrderForUpdate(tx, order.id);
      if (!lockedOrder) throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });

      if (lockedOrder.userId !== userId) throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });

      // Idempotency replay check before deadline/existing-pending checks so a
      // successful prior submission can be returned even after the deadline.
      const idempotencyRecord = await findIdempotencyRecord(tx, idempotencyKey, IdempotencyScope.PAYMENT_SUBMISSION);
      if (idempotencyRecord) {
        const existingPayment = idempotencyRecord.resourceId
          ? await tx.payment.findUnique({ where: { id: idempotencyRecord.resourceId } })
          : null;

        if (idempotencyRecord.requestHash !== hashIdempotencyPayload(payloadFingerprint)) {
          await deleteDuplicateUpload(imagePublicId || image, existingPayment);
          throw createError({ message: "Idempotency key reused with different payload.", status: 409, code: errorCode.invalid });
        }
        if (existingPayment) {
          // Remove the newly uploaded duplicate object created by this retry;
          // the original payment's image is never the delete target.
          await deleteDuplicateUpload(imagePublicId || image, existingPayment);
          return existingPayment;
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
          note: normalizedNote,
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

  async editCustomerPayment(
    params: EditCustomerPaymentParams,
  ): Promise<ServiceResponseT<Payment>> {
    const { orderCode, userId, image, imagePublicId, note } = params;

    if (!image) {
      throw createError({ message: "Payment screenshot is required.", status: 400, code: errorCode.invalid });
    }

    const order = await findOrderRecordByCode(orderCode);
    if (!order || order.userId !== userId) {
      throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });
    }

    let oldImageIdentifier: string | null = null;
    let updatedPayment: Payment;

    const result = await prisma.$transaction(async (tx) => {
      const lockedOrder = await lockOrderForUpdate(tx, order.id);
      if (!lockedOrder) throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });

      if (lockedOrder.userId !== userId) throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });

      if (lockedOrder.source !== OrderSource.CUSTOMER) {
        throw createError({ message: "Order is not eligible for payment edit.", status: 400, code: errorCode.invalid });
      }
      if (lockedOrder.status !== OrderStatus.PENDING && lockedOrder.status !== OrderStatus.ACCEPTED) {
        throw createError({ message: "Order is not eligible for payment edit.", status: 400, code: errorCode.invalid });
      }

      const payment = await tx.payment.findFirst({
        where: { orderId: lockedOrder.id, deletedAt: null },
      });
      if (!payment) {
        throw createError({ message: "Payment not found.", status: 404, code: errorCode.notFound });
      }
      if (payment.status !== PaymentStatus.PENDING) {
        throw createError({ message: "Only PENDING payments can be edited.", status: 400, code: errorCode.invalid });
      }

      oldImageIdentifier = payment.imagePublicId ?? payment.image ?? null;

      updatedPayment = await tx.payment.update({
        where: { id: payment.id },
        data: {
          image,
          imagePublicId: imagePublicId ?? null,
          note: note ?? null,
        },
      });

      return updatedPayment;
    });

    // Delete the old image only after the transaction commits successfully.
    const newIdentifier = imagePublicId ?? image ?? null;
    if (oldImageIdentifier && oldImageIdentifier !== newIdentifier) {
      try {
        await new StorageService().deleteFile(oldImageIdentifier, "order");
      } catch (error) {
        console.warn("Old payment image cleanup failed:", error);
      }
    }

    return { success: true, data: result, message: "Payment updated successfully." };
  }

  async deleteCustomerPayment(
    params: DeleteCustomerPaymentParams,
  ): Promise<ServiceResponseT<null>> {
    const { orderCode, userId } = params;

    const order = await findOrderRecordByCode(orderCode);
    if (!order || order.userId !== userId) {
      throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });
    }

    let imageIdentifier: string | null = null;

    const result = await prisma.$transaction(async (tx) => {
      const lockedOrder = await lockOrderForUpdate(tx, order.id);
      if (!lockedOrder) throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });

      if (lockedOrder.userId !== userId) throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });

      const deadlineRows = await tx.$queryRaw<{ now: Date; deadline: Date | null }[]>`
        SELECT NOW() as "now", "paymentSubmissionDeadline" as "deadline"
        FROM "Order" WHERE "id" = ${lockedOrder.id}
      `;
      const now = deadlineRows[0]?.now ?? new Date();
      const deadline = deadlineRows[0]?.deadline ?? null;
      if (!deadline || now > deadline) {
        throw createError({ message: "Payment deletion deadline has passed.", status: 400, code: errorCode.invalid });
      }

      const payment = await tx.payment.findFirst({
        where: { orderId: lockedOrder.id, deletedAt: null },
      });
      if (!payment) {
        throw createError({ message: "Payment not found.", status: 404, code: errorCode.notFound });
      }
      if (payment.status !== PaymentStatus.PENDING) {
        throw createError({ message: "Only PENDING payments can be deleted.", status: 400, code: errorCode.invalid });
      }

      imageIdentifier = payment.imagePublicId ?? payment.image ?? null;

      await tx.payment.update({
        where: { id: payment.id },
        data: { deletedAt: new Date() },
      });

      return payment;
    });

    // Delete the image only after the transaction commits successfully.
    if (imageIdentifier) {
      try {
        await new StorageService().deleteFile(imageIdentifier, "order");
      } catch (error) {
        console.warn("Payment image cleanup failed:", error);
      }
    }

    return { success: true, data: null, message: "Payment deleted successfully." };
  }
}