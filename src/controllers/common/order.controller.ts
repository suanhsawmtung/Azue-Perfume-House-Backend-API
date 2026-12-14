import { NextFunction, Response } from "express";
import { errorCode } from "../../config/error-code";
import { OrderService } from "../../services/order/order.service";
import { CustomerPaymentService } from "../../services/payment/customer.service";
import { CustomRequest } from "../../types/common";
import { createError } from "../../utils/common";

const orderService = new OrderService();
const customerPaymentService = new CustomerPaymentService();

export const listMyOrders = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { userId } = req;
    if (!userId) throw createError({ message: "Unauthenticated", status: 401, code: errorCode.unauthenticated });
    const result = await orderService.listMyOrders(userId, req.query);
    return res.status(200).json(result);
  } catch (error: any) { next(error); }
};

export const cancelMyOrder = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { code } = req.params;
    if (!code) throw createError({ message: "Order code is required", status: 400, code: errorCode.invalid });
    const result = await orderService.cancelMyOrder(code, req.body);
    return res.status(200).json(result);
  } catch (error: any) { next(error); }
};

export const placeOrder = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const file = (req as any).file as Express.Multer.File | undefined;
    const storageFile = (req as any).storageFile;
    const result = await orderService.placeOrder({
      ...req.body,
      imageFilename: storageFile?.value || file?.filename,
      imagePublicId: storageFile?.publicId,
      userId: req.userId,
      idempotencyKey: req.get("Idempotency-Key") || "",
    });
    return res.status(201).json(result);
  } catch (error: any) { next(error); }
};

export const submitPayment = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { code } = req.params;
    const { userId } = req;
    if (!userId) throw createError({ message: "Unauthenticated", status: 401, code: errorCode.unauthenticated });
    if (!code) throw createError({ message: "Order code is required", status: 400, code: errorCode.invalid });
    const storageFile = (req as any).storageFile;
    const result = await customerPaymentService.submitPayment({
      orderCode: code,
      userId,
      image: storageFile?.value || null,
      imagePublicId: storageFile?.publicId || null,
      imageContentHash: storageFile?.contentHash || null,
      note: (req.body as any)?.note ?? null,
      idempotencyKey: req.get("Idempotency-Key") || "",
    });
    return res.status(201).json(result);
  } catch (error: any) { next(error); }
};

export const editMyPayment = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { code } = req.params;
    const { userId } = req;
    if (!userId) throw createError({ message: "Unauthenticated", status: 401, code: errorCode.unauthenticated });
    if (!code) throw createError({ message: "Order code is required", status: 400, code: errorCode.invalid });
    const storageFile = (req as any).storageFile;
    const result = await customerPaymentService.editCustomerPayment({
      orderCode: code,
      userId,
      image: storageFile?.value || null,
      imagePublicId: storageFile?.publicId || null,
      note: (req.body as any)?.note ?? null,
    });
    return res.status(200).json(result);
  } catch (error: any) { next(error); }
};

export const deleteMyPayment = async (
  req: CustomRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { code } = req.params;
    const { userId } = req;
    if (!userId) throw createError({ message: "Unauthenticated", status: 401, code: errorCode.unauthenticated });
    if (!code) throw createError({ message: "Order code is required", status: 400, code: errorCode.invalid });
    const result = await customerPaymentService.deleteCustomerPayment({
      orderCode: code,
      userId,
    });
    return res.status(200).json(result);
  } catch (error: any) { next(error); }
};
