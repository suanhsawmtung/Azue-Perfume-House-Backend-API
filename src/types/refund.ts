import { Refund, RefundStatus } from "@prisma/client";

export interface ListRefundsParams {
  limit?: number;
  offset?: number;
  search?: string;
  status?: RefundStatus;
}

export interface ParseRefundQueryParamsResult {
  pageSize: number;
  offset: number;
  search?: string | undefined;
  status?: RefundStatus | undefined;
}

export interface CreateRefundParams {
  orderCode: string;
  amount: number;
  reason?: string;
}

export interface UpdateRefundParams {
  reason?: string;
}

export interface VoidRefundParams {
  voidReason: string;
  voidById: number;
}

export type ListRefundT = Refund & {
  order: {
    id: number;
    code: string;
  };
};

export type ListRefundResultT = {
  items: ListRefundT[];
  currentPage: number;
  totalPages: number;
  pageSize: number;
};
