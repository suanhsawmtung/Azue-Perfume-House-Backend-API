import { Prisma,
  Payment,
  PaymentMethod,
  PaymentStatus,
} from "@prisma/client";

export interface ListPaymentsParams {
  limit?: number | undefined;
  offset?: number | undefined;
  search?: string | undefined;
  method?: PaymentMethod | undefined;
  status?: PaymentStatus | undefined;
}

export interface ParsePaymentQueryParamsResult {
  pageSize: number;
  offset: number;
  search?: string | undefined;
  method?: PaymentMethod | undefined;
  status?: PaymentStatus | undefined;
}

export interface CreatePaymentParams {
  orderCode: string;
  method: PaymentMethod;
  amount: number;
  reference?: string | undefined;
  note?: string | undefined;
  paidAt?: Date | undefined;
  image?: string | null | undefined;
  imagePublicId?: string | null | undefined;
  createdById: number;
}

export interface UpdatePaymentParams {
  reference?: string | undefined;
  note?: string | undefined;
  paidAt?: Date | undefined;
  method?: PaymentMethod | undefined;
  image?: string | null | undefined;
  imagePublicId?: string | null | undefined;
  voidReason?: string | null | undefined;
}

export interface VoidPaymentParams {
  voidReason: string;
  voidById: number;
}

export type PaymentOrderT = {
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

export type PaymentVoidedByT = {
  id: number;
  firstName: string | null;
  lastName: string | null;
  username: string;
  email: string;
};

export type PaymentT = Payment & {
  order: PaymentOrderT;
  voidedBy: PaymentVoidedByT | null;
};

export type ListPaymentT = PaymentT;

export type ListPaymentResultT = {
  items: ListPaymentT[];
  currentPage: number;
  totalPages: number;
  pageSize: number;
};