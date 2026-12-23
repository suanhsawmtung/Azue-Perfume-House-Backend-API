import { Role } from "@prisma/client";
import express, { Router } from "express";
import {
  createPayment,
  getPaymentDetail,
  listPayments,
  updatePayment,
  verifyPayment,
  voidPayment
} from "../../../../controllers/admin/payment.controller";
import { permit } from "../../../../middlewares/check-permissions";
import { isAuthenticated } from "../../../../middlewares/ensure-authenticated";
import { handleValidationError } from "../../../../middlewares/error-handler";
import { handleMulterError, uploadPaymentImage } from "../../../../middlewares/file-upload";
import {
  createPaymentValidation,
  updatePaymentValidation,
  verifyPaymentValidation,
  voidPaymentValidation,
} from "../../../../validations/payment.validation";

const router: Router = express.Router();

router.get(
  "/",
  isAuthenticated,
  permit(true, Role.ADMIN),
  listPayments
);

router.get(
  "/:id",
  isAuthenticated,
  permit(true, Role.ADMIN),
  getPaymentDetail
);

router.post(
  "/",
  isAuthenticated,
  permit(true, Role.ADMIN),
  uploadPaymentImage,
  handleMulterError,
  createPaymentValidation,
  handleValidationError,
  createPayment
);

router.patch(
  "/:id",
  isAuthenticated,
  permit(true, Role.ADMIN),
  uploadPaymentImage,
  handleMulterError,
  updatePaymentValidation,
  handleValidationError,
  updatePayment
);

router.patch(
  "/:id/void",
  isAuthenticated,
  permit(true, Role.ADMIN),
  voidPaymentValidation,
  handleValidationError,
  voidPayment
);

router.patch(
  "/:id/verify",
  isAuthenticated,
  permit(true, Role.ADMIN),
  verifyPaymentValidation,
  handleValidationError,
  verifyPayment
);

export default router;
