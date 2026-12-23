import { Role } from "@prisma/client";
import express, { Router } from "express";
import {
  createRefund,
  getRefundDetail,
  listRefunds,
  updateRefund,
  voidRefund
} from "../../../../controllers/admin/refund.controller";
import { permit } from "../../../../middlewares/check-permissions";
import { isAuthenticated } from "../../../../middlewares/ensure-authenticated";
import { handleValidationError } from "../../../../middlewares/error-handler";
import { handleMulterError, uploadRefundImage } from "../../../../middlewares/file-upload";
import {
  createRefundValidation,
  updateRefundValidation,
  voidRefundValidation,
} from "../../../../validations/refund.validation";

const router: Router = express.Router();

router.get(
  "/", 
  isAuthenticated, 
  permit(true, Role.ADMIN), 
  listRefunds
);

router.get(
  "/:id", 
  isAuthenticated, 
  permit(true, Role.ADMIN), 
  getRefundDetail
);

router.post(
  "/",
  isAuthenticated,
  permit(true, Role.ADMIN),
  uploadRefundImage,
  handleMulterError,
  createRefundValidation,
  handleValidationError,
  createRefund
);

router.patch(
  "/:id",
  isAuthenticated,
  permit(true, Role.ADMIN),
  uploadRefundImage,
  handleMulterError,
  updateRefundValidation,
  handleValidationError,
  updateRefund
);

router.patch(
  "/:id/void", 
  isAuthenticated, 
  permit(true, Role.ADMIN),
  voidRefundValidation,
  handleValidationError,
  voidRefund
);

export default router;
