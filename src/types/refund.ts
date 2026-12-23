import { Prisma,
  Refund,
  RefundStatus,
} from "@prisma/client";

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
  image?: string | null;
  imagePublicId?: string | null;
}

export interface UpdateRefundParams {
  reason?: string;
  image?: string | null;
  imagePublicId?: string | null;
  voidReason?: string | null;
}

export interface VoidRefundParams {
  voidReason: string;
  voidById: number;
}

export type RefundOrderT = {
  id: number;
  code: string;
  status: string;
  paymentStatus: string;
  totalPrice: Prisma.Decimal;
  userId: number;
  user: {
    id: number;
    firstName: string | null;
    lastName: string | null;
    username: string;
    email: string;
  };
};

export type RefundVoidedByT = {
  id: number;
  firstName: string | null;
  lastName: string | null;
  username: string;
  email: string;
};

export type RefundT = Refund & {
  order: RefundOrderT;
  voidedBy: RefundVoidedByT | null;
};

export type ListRefundT = RefundT;

export type ListRefundResultT = {
  items: ListRefundT[];
  currentPage: number;
  totalPages: number;
  pageSize: number;
};