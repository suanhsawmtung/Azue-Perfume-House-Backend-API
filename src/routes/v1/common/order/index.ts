import express, { Router } from "express";
import {
  cancelMyOrder,
  deleteMyPayment,
  editMyPayment,
  listMyOrders,
  placeOrder,
  submitPayment,
} from "../../../../controllers/common/order.controller";
import { isAuthenticated } from "../../../../middlewares/ensure-authenticated";
import { handleValidationError } from "../../../../middlewares/error-handler";
import {
  handleMulterError,
  uploadOrderImage,
} from "../../../../middlewares/file-upload";
import { paymentIdempotencyPreCheck } from "../../../../middlewares/payment-idempotency-precheck";
import { parseJsonFields } from "../../../../middlewares/parse-json-fields";
import { normalLimiter } from "../../../../middlewares/rate-limiter";
import {
  cancelMyOrderValidation,
  placeOrderValidation,
} from "../../../../validations/order.validation";

const router: Router = express.Router();

router.get("/", isAuthenticated, normalLimiter, listMyOrders);

router.patch(
  "/:code/cancel",
  isAuthenticated,
  normalLimiter,
  cancelMyOrderValidation,
  handleValidationError,
  cancelMyOrder,
);

router.post(
  "/",
  isAuthenticated,
  normalLimiter,
  uploadOrderImage,
  handleMulterError,
  parseJsonFields(["items"]),
  placeOrderValidation,
  handleValidationError,
  placeOrder,
);

router.post(
  "/:code/payments",
  isAuthenticated,
  normalLimiter,
  paymentIdempotencyPreCheck,
  uploadOrderImage,
  handleMulterError,
  submitPayment,
);

router.patch(
  "/:code/payments",
  isAuthenticated,
  normalLimiter,
  uploadOrderImage,
  handleMulterError,
  editMyPayment,
);

router.delete(
  "/:code/payments",
  isAuthenticated,
  normalLimiter,
  deleteMyPayment,
);

export default router;
