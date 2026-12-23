import { NextFunction, Response } from "express";
import { errorCode } from "../../config/error-code";
import { AdminPaymentService } from "../../services/payment/admin.service";
import { CustomRequest } from "../../types/common";
import { createError } from "../../utils/common";
import { cleanupUploadedFiles } from "../../utils/file-cleanup";

const adminPaymentService = new AdminPaymentService();

export const listPayments = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const result = await adminPaymentService.listPayments(req.query);
    return res.status(200).json(result);
  } catch (error: any) {
    next(error);
  }
};

export const getPaymentDetail = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const id = Number(req.params.id);

    if (isNaN(id)) {
      throw createError({
        message: "Valid Payment ID is required.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const result = await adminPaymentService.getPaymentDetail(id);
    return res.status(200).json(result);
  } catch (error: any) {
    next(error);
  }
};

export const createPayment = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const { userId } = req;
    if (!userId) {
      throw createError({
        message: "Unauthenticated.",
        status: 401,
        code: errorCode.unauthenticated,
      });
    }

    const file = (req as any).file as Express.Multer.File | undefined;
    const storageFile = (req as any).storageFile;

    const result = await adminPaymentService.createPayment({
      ...req.body,
      image: storageFile?.value || file?.filename || null,
      imagePublicId: storageFile?.publicId || null,
      createdById: userId,
    });

    (req as any).uploadedFiles = [];

    return res.status(201).json(result);
  } catch (error: any) {
    await cleanupUploadedFiles(req);
    next(error);
  }
};

export const updatePayment = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const id = Number(req.params.id);

    if (isNaN(id)) {
      throw createError({
        message: "Valid Payment ID is required.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    if ((req as any).file || (req as any).storageFile) {
      throw createError({
        message:
          "Payment image cannot be updated. Void this payment and create a new one if the screenshot or amount needs correction.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const result = await adminPaymentService.updatePayment(id, {
      ...req.body,
    });
    return res.status(200).json(result);
  } catch (error: any) {
    await cleanupUploadedFiles(req);
    next(error);
  }
};

export const voidPayment = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const { userId } = req;
    if (!userId) {
      throw createError({
        message: "Unauthenticated.",
        status: 401,
        code: errorCode.unauthenticated,
      });
    }

    const id = Number(req.params.id);

    if (isNaN(id)) {
      throw createError({
        message: "Valid Payment ID is required.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const result = await adminPaymentService.voidPayment(id, {
      voidReason: req.body.voidReason,
      voidById: userId,
    });
    return res.status(200).json(result);
  } catch (error: any) {
    next(error);
  }
};

export const verifyPayment = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const id = Number(req.params.id);
    const { status, amount } = req.body;

    if (isNaN(id)) {
      throw createError({
        message: "Valid Payment ID is required.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    let result;
    if (status === "SUCCESS") {
      result = await adminPaymentService.approvePayment(id, Number(amount));
    } else if (status === "FAILED") {
      result = await adminPaymentService.rejectPayment(id);
    } else {
      throw createError({
        message: "Invalid status update. Only SUCCESS or FAILED are allowed.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    return res.status(200).json(result);
  } catch (error: any) {
    next(error);
  }
};
