import { NextFunction, Response } from "express";
import { errorCode } from "../../config/error-code";
import { AdminRefundService } from "../../services/refund/admin.service";
import { CustomRequest } from "../../types/common";
import { createError } from "../../utils/common";
import { cleanupUploadedFiles } from "../../utils/file-cleanup";

const adminRefundService = new AdminRefundService();

export const listRefunds = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const result = await adminRefundService.listRefunds(req.query);
    return res.status(200).json(result);
  } catch (error: any) {
    next(error);
  }
};

export const getRefundDetail = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      throw createError({
        message: "Valid Refund ID is required.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const result = await adminRefundService.getRefundDetail(id);
    return res.status(200).json(result);
  } catch (error: any) {
    next(error);
  }
};

export const createRefund = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const createdById = req.userId;
    if (!createdById) {
      throw createError({
        message: "Authenticated admin ID is required.",
        status: 401,
        code: errorCode.unauthenticated,
      });
    }
    const file = (req as any).file as Express.Multer.File | undefined;
    const storageFile = (req as any).storageFile;

    const result = await adminRefundService.createRefund(
      {
        ...req.body,
        image: storageFile?.value || file?.filename || null,
        imagePublicId: storageFile?.publicId || null,
      },
      createdById,
    );

    (req as any).uploadedFiles = [];

    return res.status(201).json(result);
  } catch (error: any) {
    await cleanupUploadedFiles(req);
    next(error);
  }
};

export const updateRefund = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      throw createError({
        message: "Valid Refund ID is required.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    if ((req as any).file || (req as any).storageFile) {
      throw createError({
        message:
          "Refund image cannot be updated. Void this refund and create a new one if the evidence or amount needs correction.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const result = await adminRefundService.updateRefund(id, {
      ...req.body,
      reason: req.body.reason ?? null,
    });
    return res.status(200).json(result);
  } catch (error: any) {
    await cleanupUploadedFiles(req);
    next(error);
  }
};

export const voidRefund = async (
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

    if (!Number.isInteger(id) || id <= 0) {
      throw createError({
        message: "Valid Refund ID is required.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const result = await adminRefundService.deleteRefund(id, {
      voidReason: req.body.voidReason,
      voidById: userId,
    });
    return res.status(200).json(result);
  } catch (error: any) {
    next(error);
  }
};
