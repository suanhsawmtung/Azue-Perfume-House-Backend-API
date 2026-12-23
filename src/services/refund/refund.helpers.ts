import { Prisma, RefundStatus } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { safeUserWithIdSelect } from "../../types/safe-user";
import type {
  ListRefundsParams,
  ParseRefundQueryParamsResult,
} from "../../types/refund";

export const parseRefundQueryParams = (
  query: any,
): ParseRefundQueryParamsResult => {
  const pageSizeParam = Number(query.limit);
  const pageSize =
    Number.isNaN(pageSizeParam) || pageSizeParam <= 0
      ? 10
      : Math.min(pageSizeParam, 50);

  const offsetParam = Number(query.offset);
  const offset = Number.isNaN(offsetParam) || offsetParam < 0 ? 0 : offsetParam;

  const search =
    typeof query.search === "string" && query.search.trim().length > 0
      ? query.search.trim()
      : undefined;

  let status: RefundStatus | undefined;
  if (typeof query.status === "string") {
    const statusValue = query.status.trim();
    if (Object.values(RefundStatus).includes(statusValue as RefundStatus)) {
      status = statusValue as RefundStatus;
    }
  }

  return {
    pageSize,
    offset,
    search,
    status,
  };
};

export const buildRefundWhereClause = ({
  search,
  status,
}: ListRefundsParams): Prisma.RefundWhereInput => {
  const where: Prisma.RefundWhereInput = {
    deletedAt: null,
  };

  if (search) {
    where.OR = [
      {
        reason: {
          contains: search,
          mode: "insensitive",
        },
      },
      {
        order: {
          code: {
            contains: search,
            mode: "insensitive",
          },
        },
      },
    ];
  }

  if (status) {
    where.status = status;
  }

  return where;
};

export const refundListSelect = {
  id: true,
  orderId: true,
  amount: true,
  reason: true,
  image: true,
  imagePublicId: true,
  voidedAt: true,
  voidedById: true,
  voidReason: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
  status: true,
  order: {
    select: {
      id: true,
      code: true,
      status: true,
      paymentStatus: true,
      totalPrice: true,
      userId: true,
      user: {
        select: safeUserWithIdSelect,
      },
    },
  },
  voidedBy: {
    select: safeUserWithIdSelect,
  },
} satisfies Prisma.RefundSelect;

export const findRefundById = async (id: number) => {
  return await prisma.refund.findFirst({
    where: {
      id,
      deletedAt: null,
    },
    select: refundListSelect,
  });
};

export const findRefundByIdWithOrder = async (id: number) => {
  return await prisma.refund.findFirst({
    where: {
      id,
      deletedAt: null,
    },
    select: refundListSelect,
  });
};

export const createRefundRecord = async (
  createRefundData: Prisma.RefundCreateInput,
) => {
  return await prisma.refund.create({
    data: createRefundData,
    select: refundListSelect,
  });
};

export const updateRefundRecord = async (
  id: number,
  updateRefundData: Prisma.RefundUpdateInput,
) => {
  return await prisma.refund.update({
    where: { id },
    data: updateRefundData,
    select: refundListSelect,
  });
};

export const deleteRefundRecord = async (id: number) => {
  return await prisma.refund.update({
    where: { id },
    data: {
      deletedAt: new Date(),
    },
  });
};