import { body } from "express-validator";

export const createRefundValidation = [
  body("orderCode")
    .notEmpty()
    .withMessage("Order code is required.")
    .isString()
    .withMessage("Order code must be a string."),
  body("amount")
    .notEmpty()
    .withMessage("Amount is required.")
    .isFloat({ gt: 0 })
    .withMessage("Amount must be a positive number."),
  body("reason")
    .optional()
    .isString()
    .withMessage("Reason must be a string.")
    .isLength({ max: 500 })
    .withMessage("Reason must be at most 500 characters."),
];

export const updateRefundValidation = [
  body("reason")
    .optional()
    .isLength({ max: 500 })
    .withMessage("Reason must be at most 500 characters."),
];

export const voidRefundValidation = [
  body("voidReason")
    .notEmpty()
    .withMessage("Void reason is required.")
    .trim()
    .isLength({ min: 1, max: 500 })
    .withMessage("Void reason must be between 1 and 500 characters."),
];
