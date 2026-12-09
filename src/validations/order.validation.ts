import { OrderStatus } from "@prisma/client";
import { body } from "express-validator";

const orderValidation = [
  body("status")
    .optional()
    .isIn(Object.values(OrderStatus))
    .withMessage(
      `Status must be one of: ${Object.values(OrderStatus).join(", ")}.`,
    ),
  body("customerName")
    .optional()
    .trim()
    .isLength({ max: 100 })
    .withMessage("Customer name must be at most 100 characters."),
  body("customerPhone")
    .optional()
    .trim()
    .isLength({ max: 15 })
    .withMessage("Customer phone must be at most 15 characters."),
  body("customerAddress")
    .optional()
    .trim()
    .isLength({ max: 255 })
    .withMessage("Customer address must be at most 255 characters."),
  body("customerNotes")
    .optional()
    .trim()
    .isLength({ max: 500 })
    .withMessage("Customer notes must be at most 500 characters."),
  body("items")
    .isArray({ min: 1 })
    .withMessage(
      "Order items array is required and must contain at least one item.",
    )
    .custom((items) => {
      if (!Array.isArray(items)) {
        return false;
      }
      return items.every((item: any) => {
        return (
          typeof item.itemId === "number" &&
          item.itemId > 0 &&
          typeof item.quantity === "number" &&
          item.quantity > 0 &&
          (item.price === undefined ||
            (typeof item.price === "number" && item.price >= 0))
        );
      });
    })
    .withMessage(
      "Each item must have itemId (positive integer) and quantity (positive integer). Price is ignored and may be omitted.",
    ),
];

export const createOrderValidation = orderValidation;

const updateOrderValidation = [
  ...orderValidation,
  body("rejectedReason")
    .optional()
    .trim()
    .isLength({ max: 255 })
    .withMessage("Rejected reason must be at most 255 characters."),
  body("cancelledReason")
    .optional()
    .trim()
    .isLength({ max: 255 })
    .withMessage("Cancelled reason must be at most 255 characters."),
];

export { updateOrderValidation };

export const cancelMyOrderValidation = [
  body("cancelledReason")
    .exists()
    .withMessage("Reason is required.")
    .notEmpty()
    .withMessage("Reason cannot be empty.")
    .trim(),
];

export const placeOrderValidation = [
  body("customerName")
    .exists()
    .withMessage("Customer name is required.")
    .notEmpty()
    .withMessage("Customer name cannot be empty")
    .trim()
    .isLength({ max: 100 })
    .withMessage("Customer name must be at most 100 characters."),
  body("customerPhone")
    .exists()
    .withMessage("Customer phone is required.")
    .notEmpty()
    .withMessage("Customer phone cannot be empty")
    .trim()
    .matches(/^\+?[0-9 ]+$/)
    .withMessage("Phone number can only contain numbers, +, and spaces.")
    .isLength({ max: 15 })
    .withMessage("Customer phone must be at most 15 characters."),
  body("customerAddress")
    .exists()
    .withMessage("Customer address is required.")
    .notEmpty()
    .withMessage("Customer address cannot be empty")
    .trim()
    .isLength({ max: 255 })
    .withMessage("Customer address must be at most 255 characters."),
  body("customerNotes")
    .optional()
    .trim()
    .isLength({ max: 500 })
    .withMessage("Customer notes must be at most 500 characters."),
  body("items")
    .isArray({ min: 1 })
    .withMessage(
      "Order items array is required and must contain at least one item.",
    )
    .custom((items) => {
      if (!Array.isArray(items)) {
        return false;
      }
      return items.every((item: any) => {
        return (
          typeof item.productVariantId === "number" &&
          item.productVariantId > 0 &&
          typeof item.quantity === "number" &&
          item.quantity > 0
        );
      });
    })
    .withMessage(
      "Each item must have product variant id (positive integer), quantity (positive integer).",
    ),
];
