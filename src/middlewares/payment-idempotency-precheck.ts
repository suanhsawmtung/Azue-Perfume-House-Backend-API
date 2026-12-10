import { NextFunction, Request, Response } from "express";
import { IdempotencyScope } from "@prisma/client";
import { errorCode } from "../config/error-code";
import { createError } from "../utils/common";
import { prisma } from "../lib/prisma";
import { findIdempotencyRecord } from "../services/idempotency/idempotency.service";
import { findOrderRecordByCode } from "../services/order/order.helpers";

export const paymentIdempotencyPreCheck = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const idempotencyKey = req.get("Idempotency-Key");
  if (!idempotencyKey || !idempotencyKey.trim()) {
    throw createError({ message: "Idempotency-Key header is required.", status: 400, code: errorCode.invalid });
  }

  const { code } = req.params;
  const userId = (req as unknown as { userId?: number }).userId;

  if (!code || !userId) {
    return next();
  }

  // Verify order ownership without leaking existence to non-owners.
  const order = await findOrderRecordByCode(code);
  if (!order || order.userId !== userId) {
    throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });
  }

  // Read-only lookup of a completed idempotency record. Does not mark complete.
  // The result is not used for an early return because uploaded image content
  // is unavailable before Multer runs, so payload identity cannot be safely
  // established here. The service-level idempotency check remains authoritative.
  await findIdempotencyRecord(prisma, idempotencyKey.trim(), IdempotencyScope.PAYMENT_SUBMISSION);

  return next();
};
