import {
  Order,
  OrderPaymentStatus,
  OrderSource,
  OrderStatus,
} from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { CursorPaginationResultT, ServiceResponseT } from "../../types/common";
import {
  ListOrdersParams,
  MyOrderT,
  PlaceOrderParams,
} from "../../types/order";
import {
  buildOrderWhereClause,
  enrichOrders,
  findOrderRecordByCode,
  generateOrderCode,
  parseOrderQueryParams,
} from "./order.helpers";

import { errorCode } from "../../config/error-code";
import { OrderDto } from "../../dtos/order.dto";
import { createError } from "../../utils/common";
import { findUserById } from "../user/user.helpers";
import { IOrderService } from "./order.interface";
import {
  aggregateReservationRequests,
  InsufficientStockError,
  releaseActiveReservations,
  reserveOrderInventory,
} from "../inventory/reservation.service";
import {
  completeIdempotencyRecord,
  createIdempotencyRecord,
  findIdempotencyRecord,
  hashIdempotencyPayload,
} from "../idempotency/idempotency.service";
import { IdempotencyScope, IdempotencyStatus } from "@prisma/client";
import { enqueueOrderExpiration } from "../../jobs/order-expiration.queue";
import { lockOrderForUpdate } from "./order-locking";

export class OrderService implements IOrderService {
  async listMyOrders(
    userId: number,
    params: ListOrdersParams,
  ): Promise<ServiceResponseT<CursorPaginationResultT<MyOrderT>>> {
    const { pageSize, cursor, search, condition } =
      parseOrderQueryParams(params);

    const where = buildOrderWhereClause({
      ...(search && { search }),
      ...(condition && { condition }),
      userId,
      source: OrderSource.CUSTOMER,
    });

    const [items, totalCount] = await Promise.all([
      prisma.order.findMany({
        where,
        take: pageSize + 1,
        ...(cursor && { cursor: { id: cursor } }),
        skip: cursor ? 1 : 0,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          code: true,
          image: true,
          status: true,
          paymentStatus: true,
          paymentSubmissionDeadline: true,
          createdAt: true,
          totalPrice: true,
          customerAddress: true,
          customerName: true,
          customerNotes: true,
          customerPhone: true,
          rejectedReason: true,
          cancelledReason: true,
          payments: true,
          refunds: true,
          orderItems: {
            select: {
              quantity: true,
              price: true,
              productVariant: {
                select: {
                  size: true,
                  images: {
                    where: {
                      isPrimary: true,
                    },
                    select: {
                      path: true,
                    },
                  },
                  product: {
                    select: {
                      id: true,
                      name: true,
                      slug: true,
                      brand: {
                        select: {
                          name: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.order.count({
        where,
      }),
    ]);

    let nextCursor: number | null = null;
    if (items.length > pageSize) {
      items.pop();
      nextCursor = items[items.length - 1]?.id || null;
    }

    return {
      success: true,
      data: {
        items: (await enrichOrders(items)).map((order) =>
          OrderDto.toOrderCard(order),
        ),
        nextCursor,
        totalCount,
      },
      message: null,
    };
  }

  async cancelMyOrder(code: string, params: { cancelledReason: string }) {
    const order = await findOrderRecordByCode(code);

    if (!order) {
      throw createError({
        message: "Order not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    if (order.status === OrderStatus.CANCELLED) {
      throw createError({
        message: "Order is already cancelled.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    if (
      !([OrderStatus.PENDING, OrderStatus.ACCEPTED] as OrderStatus[]).includes(
        order.status,
      )
    ) {
      throw createError({
        message: "Order cannot be cancelled.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const current = await lockOrderForUpdate(tx, order.id);
      if (!current || !([OrderStatus.PENDING, OrderStatus.ACCEPTED] as OrderStatus[]).includes(current.status)) {
        throw createError({
          message: "Order has changed and can no longer be cancelled.",
          status: 409,
          code: errorCode.invalid,
        });
      }
      const updatedOrder = await tx.order.update({
        where: {
          id: order.id,
        },
        data: {
          status: OrderStatus.CANCELLED,
          cancelledReason: params.cancelledReason,
        },
      });

      await releaseActiveReservations(tx, order.id);

      return updatedOrder;
    });

    return {
      success: true,
      data: result,
      message: "Order cancelled successfully",
    };
  }

  async placeOrder(params: PlaceOrderParams): Promise<ServiceResponseT<Order>> {
    const {
      customerName,
      customerPhone,
      customerAddress,
      customerNotes,
      items,
      idempotencyKey,
      imageFilename,
      imagePublicId,
      userId,
    } = params;

    if (!userId) {
      throw createError({
        message: "You must be logged in to create an order.",
        status: 401,
        code: errorCode.unauthenticated,
      });
    }

    const orderUserId = parseInt(String(userId), 10);
    const user = await findUserById(orderUserId);
    if (!user) {
      throw createError({
        message: "User not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    if (!items || items.length === 0) {
      throw createError({
        message: "Order items are required and must contain at least one item.",
        status: 400,
        code: errorCode.invalid,
      });
    }
    if (!idempotencyKey || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
      throw createError({ message: "A valid Idempotency-Key UUID is required.", status: 400, code: errorCode.invalid });
    }

    let aggregatedItems;
    try {
      aggregatedItems = aggregateReservationRequests(items.map((item) => ({
        productVariantId: Number(item.productVariantId),
        quantity: Number(item.quantity),
      })));
    } catch (error) {
      throw createError({ message: error instanceof Error ? error.message : "Invalid order items.", status: 422, code: errorCode.invalid });
    }

    const requestPayload = {
      customerName: customerName?.trim() ?? null,
      customerPhone: customerPhone?.trim() ?? null,
      customerAddress: customerAddress?.trim() ?? null,
      customerNotes: customerNotes?.trim() ?? null,
      items: aggregatedItems,
    };
    const requestHash = hashIdempotencyPayload(requestPayload);
    const windowHours = Number(process.env.PAYMENT_SUBMISSION_WINDOW_HOURS ?? 24);
    if (!Number.isFinite(windowHours) || windowHours <= 0) {
      throw new Error("PAYMENT_SUBMISSION_WINDOW_HOURS must be a positive number.");
    }

    const loadIdempotentOrder = async (record: {
      userId: number | null;
      requestHash: string;
      status: IdempotencyStatus;
      resourceId: number | null;
    }) => {
      if (record.userId !== orderUserId || record.requestHash !== requestHash) {
        throw createError({ message: "Idempotency-Key was already used with a different request.", status: 409, code: errorCode.invalid });
      }
      if (record.status !== IdempotencyStatus.COMPLETED || record.resourceId === null) {
        throw createError({ message: "A request with this Idempotency-Key is still being processed.", status: 409, code: errorCode.invalid });
      }
      const original = await prisma.order.findFirst({
        where: { id: record.resourceId, userId: orderUserId, deletedAt: null },
        include: { orderItems: true },
      });
      if (!original) throw createError({ message: "The original order for this key is unavailable.", status: 409, code: errorCode.invalid });
      return original;
    };

    let result: Order;
    try {
      result = await prisma.$transaction(async (tx) => {
        const existingKey = await findIdempotencyRecord(tx, idempotencyKey, IdempotencyScope.ORDER_CREATE);
        if (existingKey) return loadIdempotentOrder(existingKey);

        const idempotencyRecord = await createIdempotencyRecord(tx, {
          key: idempotencyKey,
          scope: IdempotencyScope.ORDER_CREATE,
          userId: orderUserId,
          requestPayload,
        });

        const variants = await tx.productVariant.findMany({
          where: { id: { in: aggregatedItems.map((item) => item.productVariantId) }, isActive: true, deletedAt: null },
        });
        const variantMap = new Map(variants.map((variant) => [variant.id, variant]));
        const verifiedItems = aggregatedItems.map((item) => {
          const variant = variantMap.get(item.productVariantId);
          if (!variant) throw createError({ message: "Product variant not found or inactive.", status: 404, code: errorCode.notFound });
          return {
            itemId: item.productVariantId,
            quantity: item.quantity,
            price: Number(variant.discount) > 0 ? Number(variant.discount) : Number(variant.price),
          };
        });
        const calculatedTotalPrice = verifiedItems.reduce((sum, item) => sum + item.price * item.quantity, 0);

        const order = await tx.order.create({
          data: {
            code: generateOrderCode(),
            userId: orderUserId,
            totalPrice: calculatedTotalPrice,
            source: OrderSource.CUSTOMER,
            status: OrderStatus.PENDING,
            paymentStatus: OrderPaymentStatus.UNPAID,
            customerName: customerName ? customerName.trim() : null,
            customerPhone: customerPhone ? customerPhone.trim() : null,
            customerAddress: customerAddress ? customerAddress.trim() : null,
            customerNotes: customerNotes ? customerNotes.trim() : null,
            paymentSubmissionDeadline: new Date(Date.now() + windowHours * 60 * 60 * 1000),
            image: imageFilename || null,
            imagePublicId: imagePublicId || null,
            orderItems: { create: verifiedItems.map((item) => ({
              productVariantId: item.itemId,
              quantity: item.quantity,
              price: item.price,
            })) },
          },
          include: { orderItems: true },
        });

        try {
          await reserveOrderInventory(tx, verifiedItems.map((item) => ({ productVariantId: item.itemId, quantity: item.quantity })), order.id);
        } catch (error) {
          if (error instanceof InsufficientStockError) {
            throw createError({
              message: "Some items no longer have enough available stock.",
              status: 409,
              code: errorCode.invalid,
              details: {
                code: "INSUFFICIENT_STOCK",
                items: [{
                  productVariantId: error.productVariantId,
                  requestedQuantity: error.requestedQuantity,
                  availableQuantity: error.availableQuantity,
                }],
              },
            });
          }
          throw error;
        }

        await completeIdempotencyRecord(tx, idempotencyRecord.id, {
          resourceType: "Order",
          resourceId: order.id,
          resourceCode: order.code,
        });
        return order;
      });
    } catch (error) {
      const existingKey = await prisma.idempotencyKey.findUnique({
        where: { scope_key: { scope: IdempotencyScope.ORDER_CREATE, key: idempotencyKey } },
      });
      if (!existingKey) throw error;
      result = await loadIdempotentOrder(existingKey);
    }

    // Post-commit (best effort): schedule delayed expiration. The helper is
    // a no-op without a deadline, dedupes via deterministic jobId on
    // idempotent replays, and never throws — Cron reconciliation (Stage 5.3)
    // recovers any missed enqueue.
    await enqueueOrderExpiration(result);

    return {
      success: true,
      data: result,
      message: "Order created successfully.",
    };
  }
}
