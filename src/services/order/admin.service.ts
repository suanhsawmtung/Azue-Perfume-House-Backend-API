import {
  Order,
  OrderPaymentStatus,
  OrderSource,
  OrderStatus,
} from "@prisma/client";
import { stringify } from "csv-stringify/sync";
import { errorCode } from "../../config/error-code";
import { OrderDto } from "../../dtos/order.dto";
import { prisma } from "../../lib/prisma";
import { ServiceResponseT } from "../../types/common";
import {
  CreateOrderParams,
  ListAdminOrdersParams,
  ListOrderResultT,
  ListOrderT,
  UpdateOrderParams,
} from "../../types/order";
import { createError } from "../../utils/common";
import { findUserById, recalculateUserPoints } from "../user/user.helpers";
import {
  buildOrderWhereClause,
  enrichOrders,
  findOrderRecordWithItemsByCode,
  findOrderWithDetailsByCode,
  generateOrderCode,
  parseOrderQueryParams,
  requireOrderCode,
} from "./order.helpers";
import { IAdminOrderService } from "./order.interface";
import {
  consumeActiveReservations,
  InsufficientStockError,
  releaseActiveReservations,
  reserveOrderInventory,
  aggregateReservationRequests,
} from "../inventory/reservation.service";
import { assertOrderStatusTransition, lockOrderForUpdate } from "./order-locking";

export class AdminOrderService implements IAdminOrderService {
  async listOrders(
    params: ListAdminOrdersParams,
  ): Promise<ServiceResponseT<ListOrderResultT>> {
    const { pageSize, offset, search, status, paymentStatus, source, userId } =
      parseOrderQueryParams(params);

    const where = buildOrderWhereClause({
      ...(search && { search }),
      ...(status && { status }),
      ...(paymentStatus && { paymentStatus }),
      ...(source && { source }),
      ...(userId && { userId }),
    });

    const [items, total] = await Promise.all([
      prisma.order.findMany({
        where,
        take: pageSize,
        skip: offset,
        orderBy: { createdAt: "desc" },
        include: {
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              username: true,
              phone: true,
              email: true,
            },
          },
          orderItems: {
            include: {
              productVariant: {
                include: {
                  product: {
                    select: {
                      id: true,
                      name: true,
                      slug: true,
                      brand: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.order.count({ where }),
    ]);

    const totalPages = Math.ceil(total / pageSize);
    const currentPage = Math.floor(offset / pageSize) + 1;

    return {
      success: true,
      data: {
        items: (await enrichOrders(items)) as ListOrderT[],
        currentPage,
        totalPages,
        pageSize,
      },
      message: null,
    };
  }

  async exportOrders(
    params: ListAdminOrdersParams,
  ): Promise<string> {
    const { search, status, paymentStatus, source, userId, condition } =
      parseOrderQueryParams(params);

    const where = buildOrderWhereClause({
      ...(search && { search }),
      ...(status && { status }),
      ...(paymentStatus && { paymentStatus }),
      ...(source && { source }),
      ...(userId && { userId }),
      ...(condition && { condition }),
    });

    const items = await prisma.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            username: true,
            phone: true,
            email: true,
          },
        },
        orderItems: {
          include: {
            productVariant: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    brand: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    const enrichedItems = (await enrichOrders(items)) as ListOrderT[];

    return stringify(
      enrichedItems.map((order) => OrderDto.toOrderCsvRow(order)),
      {
        header: true,
        columns: [
          "order_code",
          "created_at",
          "customer_name",
          "customer_phone",
          "customer_email",
          "customer_address",
          "customer_notes",
          "order_status",
          "payment_status",
          "source",
          "total_price",
          "order_items",
        ],
      },
    );
  }

  async getOrderDetail(code: string): Promise<ServiceResponseT<ListOrderT>> {
    const normalizedCode = requireOrderCode(code);
    const order = await findOrderWithDetailsByCode(normalizedCode);

    if (!order) {
      throw createError({
        message: "Order not found",
        status: 404,
        code: errorCode.notFound,
      });
    }

    return {
      success: true,
      data: order,
      message: null,
    };
  }

  async createOrder(
    params: CreateOrderParams,
  ): Promise<ServiceResponseT<Order>> {
    const {
      status,
      customerName,
      customerPhone,
      customerAddress,
      customerNotes,
      items,
      userId,
    } = params;

    if (status) {
      const allowedInitialStatuses = [
        OrderStatus.PENDING,
        OrderStatus.ACCEPTED,
      ];
      if (!allowedInitialStatuses.includes(status as "PENDING" | "ACCEPTED")) {
        throw createError({
          message: "New admin orders can only start as PENDING or ACCEPTED.",
          status: 400,
          code: errorCode.invalid,
        });
      }
    }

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

    const result = await prisma.$transaction(async (tx) => {
      const requestedItems = aggregateReservationRequests(items.map((item) => ({
        productVariantId: Number(item.itemId),
        quantity: Number(item.quantity),
      })));
      const variantIds = requestedItems.map((item) => item.productVariantId);
      const variants = await tx.productVariant.findMany({
        where: { id: { in: variantIds }, isActive: true, deletedAt: null },
      });

      const variantMap = new Map(variants.map((v) => [v.id, v]));
      const verifiedItems = requestedItems.map((item) => {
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
          source: OrderSource.ADMIN,
          status: status || OrderStatus.PENDING,
          paymentStatus: OrderPaymentStatus.UNPAID,
          customerName: customerName ? customerName.trim() : null,
          customerPhone: customerPhone ? customerPhone.trim() : null,
          customerAddress: customerAddress ? customerAddress.trim() : null,
          customerNotes: customerNotes ? customerNotes.trim() : null,
          orderItems: {
            create: verifiedItems.map((item) => ({
              productVariantId: item.itemId,
              quantity: item.quantity,
              price: item.price,
            })),
          },
        },
        include: { orderItems: true },
      });

      try {
        await reserveOrderInventory(
          tx,
          verifiedItems.map((item) => ({ productVariantId: item.itemId, quantity: item.quantity })),
          order.id,
        );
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

      return order;
    });

    return {
      success: true,
      data: result,
      message: "Order created successfully.",
    };
  }

  async updateOrder(
    code: string,
    params: UpdateOrderParams,
  ): Promise<ServiceResponseT<Order>> {
    const {
      status: newStatus,
      customerName,
      customerPhone,
      customerAddress,
      customerNotes,
      rejectedReason,
      cancelledReason,
      items,
    } = params;

    const existingOrder = await findOrderRecordWithItemsByCode(code);
    if (!existingOrder) {
      throw createError({
        message: "Order not found.",
        status: 404,
        code: errorCode.notFound,
      });
    }

    const isStatusChanged =
      newStatus !== undefined && newStatus !== existingOrder.status;

    if (isStatusChanged) {
      try {
        assertOrderStatusTransition(existingOrder.status, newStatus as OrderStatus);
      } catch {
        throw createError({
          message: `Status transition from ${existingOrder.status} to ${newStatus} is not allowed.`,
          status: 400,
          code: errorCode.invalid,
        });
      }

      if (
        existingOrder.source === OrderSource.CUSTOMER &&
        newStatus === OrderStatus.CANCELLED
      ) {
        throw createError({
          message: "You cannot cancel the customer sourced order.",
          status: 400,
          code: errorCode.invalid,
        });
      }
    }

    if (newStatus === OrderStatus.REJECTED && !rejectedReason?.trim()) {
      throw createError({
        message: "Rejected reason is required when status is REJECTED.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    if (newStatus === OrderStatus.CANCELLED && !cancelledReason?.trim()) {
      throw createError({
        message: "Cancelled reason is required when status is CANCELLED.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    // Validation: Field Locking
    const isLockedStatus = [
      OrderStatus.SHIPPED,
      OrderStatus.DELIVERED,
      OrderStatus.DONE,
      OrderStatus.CANCELLED,
      OrderStatus.REJECTED,
    ].includes(
      existingOrder.status as
        | "SHIPPED"
        | "DELIVERED"
        | "DONE"
        | "CANCELLED"
        | "REJECTED",
    );

    const isNameChanged =
      customerName !== undefined &&
      customerName.trim() !== (existingOrder.customerName || "");
    const isPhoneChanged =
      customerPhone !== undefined &&
      customerPhone.trim() !== (existingOrder.customerPhone || "");
    const isAddressChanged =
      customerAddress !== undefined &&
      customerAddress.trim() !== (existingOrder.customerAddress || "");
    const isNotesChanged =
      customerNotes !== undefined &&
      (customerNotes?.trim() || "") !== (existingOrder.customerNotes || "");
    const initialItems = existingOrder.orderItems || [];
    const isItemsChanged =
      items !== undefined &&
      (items.length !== initialItems.length ||
        items.some((item, index) => {
          const original = initialItems[index];
          return (
            !original ||
            item.itemId !== original.productVariantId ||
            item.quantity !== original.quantity ||
            Number(item.price) !== Number(original.price)
          );
        }));

    const hasActualFulfillmentChanges =
      isNameChanged ||
      isPhoneChanged ||
      isAddressChanged ||
      isNotesChanged ||
      isItemsChanged;

    if (
      existingOrder.source === OrderSource.ADMIN &&
      isLockedStatus &&
      hasActualFulfillmentChanges
    ) {
      throw createError({
        message: `Cannot modify order details when status is ${existingOrder.status}.`,
        status: 400,
        code: errorCode.invalid,
      });
    }

    if (
      existingOrder.source === OrderSource.CUSTOMER &&
      hasActualFulfillmentChanges
    ) {
      throw createError({
        message:
          "Admin cannot modify fulfillment details for customer-originated orders.",
        status: 400,
        code: errorCode.invalid,
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const current = await lockOrderForUpdate(tx, existingOrder.id);
      if (!current) {
        throw createError({ message: "Order not found.", status: 404, code: errorCode.notFound });
      }
      if (current.updatedAt.getTime() !== existingOrder.updatedAt.getTime()) {
        throw createError({
          message: "Order has changed since it was loaded. Refresh and retry.",
          status: 409,
          code: errorCode.invalid,
        });
      }
      if (isStatusChanged) {
        try {
          assertOrderStatusTransition(current.status, newStatus as OrderStatus);
        } catch {
          throw createError({
            message: `Status transition from ${current.status} to ${newStatus} is no longer allowed.`,
            status: 409,
            code: errorCode.invalid,
          });
        }
      }

      const updateData: any = {};

      if (isStatusChanged) updateData.status = newStatus;
      if (isNameChanged) updateData.customerName = customerName!.trim();
      if (isPhoneChanged) updateData.customerPhone = customerPhone!.trim();
      if (isAddressChanged)
        updateData.customerAddress = customerAddress!.trim();
      if (isNotesChanged) updateData.customerNotes = customerNotes!.trim();
      if (rejectedReason !== undefined)
        updateData.rejectedReason = rejectedReason.trim();
      if (cancelledReason !== undefined)
        updateData.cancelledReason = cancelledReason.trim();

      const updatedOrder = await tx.order.update({
        where: { id: existingOrder.id },
        data: updateData,
      });

      if (isItemsChanged) {
        await releaseActiveReservations(tx, existingOrder.id);
        const requestedItems = aggregateReservationRequests(items.map((item) => ({
          productVariantId: Number(item.itemId),
          quantity: Number(item.quantity),
        })));
        const variantIds = requestedItems.map((item) => item.productVariantId);
        const variants = await tx.productVariant.findMany({
          where: { id: { in: variantIds }, isActive: true, deletedAt: null },
        });
        const variantMap = new Map(variants.map((v) => [v.id, v]));
        const verifiedItems = requestedItems.map((item) => {
          const variant = variantMap.get(item.productVariantId);
          if (!variant) throw createError({ message: `Product variant ${item.productVariantId} not found or inactive.`, status: 404, code: errorCode.notFound });
          return {
            productVariantId: item.productVariantId,
            quantity: item.quantity,
            price: Number(variant.discount) > 0 ? Number(variant.discount) : Number(variant.price),
          };
        });
        const calculatedTotalPrice = verifiedItems.reduce((sum, item) => sum + item.price * item.quantity, 0);

        try {
          await reserveOrderInventory(tx, verifiedItems, existingOrder.id);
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

        await tx.orderItem.deleteMany({ where: { orderId: existingOrder.id } });
        await tx.orderItem.createMany({
          data: verifiedItems.map((item) => ({ orderId: existingOrder.id, ...item })),
        });

        await tx.order.update({
          where: { id: existingOrder.id },
          data: { totalPrice: calculatedTotalPrice },
        });
      }

      if (isStatusChanged) {
        if (newStatus === OrderStatus.DONE) {
          await consumeActiveReservations(tx, existingOrder.id, existingOrder.userId);

          if (existingOrder.source === OrderSource.CUSTOMER) {
            await recalculateUserPoints(existingOrder.userId);
          }
        } else if (
          newStatus === OrderStatus.REJECTED ||
          newStatus === OrderStatus.CANCELLED
        ) {
          await releaseActiveReservations(tx, existingOrder.id);
        } else if (
          existingOrder.status === OrderStatus.REJECTED &&
          newStatus === OrderStatus.PENDING
        ) {
          const existingItems = await tx.orderItem.findMany({ where: { orderId: existingOrder.id } });
          try {
            await reserveOrderInventory(
              tx,
              existingItems.map((item) => ({ productVariantId: item.productVariantId, quantity: item.quantity })),
              existingOrder.id,
            );
          } catch (error) {
            if (error instanceof InsufficientStockError) {
              throw createError({
                message: "Some order items no longer have enough available stock.",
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
        }
      }

      return updatedOrder;
    });

    return {
      success: true,
      data: result,
      message: "Order updated successfully.",
    };
  }
}
