import {
  Brand,
  Order,
  OrderItem,
  OrderPaymentStatus,
  OrderSource,
  OrderStatus,
  Product,
  ProductVariant,
  User,
} from "@prisma/client";
import { CursorPaginationParams } from "./common";

export type ListAdminOrdersParams = {
  limit?: number | string;
  offset?: number | string;
  search?: string | undefined;
  status?: OrderStatus | undefined;
  paymentStatus?: OrderPaymentStatus | undefined;
  source?: OrderSource | undefined;
  userId?: number | undefined;
};

export type ListOrdersParams = {
  search?: string | undefined;
  userId?: number | undefined;
  condition?: "all" | "active" | "inactive" | undefined;
} & CursorPaginationParams;

export type ListOrderT = Order & {
  user: Pick<
    User,
    "id" | "firstName" | "lastName" | "username" | "phone" | "email"
  >;
  orderItems?: (OrderItem & {
    productVariant?: ProductVariant & {
      product: Pick<Product, "id" | "name" | "slug"> & { brand: Brand };
    };
  })[];
  totalPaidAmount?: number;
  totalRefundAmount?: number;
};

export type ListOrderResultT = {
  items: ListOrderT[];
  currentPage: number;
  totalPages: number;
  pageSize: number;
};

export type CreateOrderParams = {
  totalPrice?: number | string;
  status?: OrderStatus;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  customerNotes?: string;
  items?: Array<{
    itemId: number | string;
    quantity: number | string;
    price: number | string;
  }>;
  userId?: number | string;
};

export type UpdateOrderParams = {
  totalPrice?: number | string;
  source?: OrderSource;
  status?: OrderStatus;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  customerNotes?: string;
  rejectedReason?: string;
  cancelledReason?: string;
  items?: Array<{
    itemId: number | string;
    quantity: number | string;
    price: number | string;
  }>;
  products?: Array<{
    productId: number | string;
    quantity: number | string;
    price: number | string;
  }>;
  image?: string | undefined;
};

export type ParseOrderQueryParamsResult = {
  pageSize: number;
  offset: number;
  cursor: number | undefined;
  search?: string | undefined;
  status?: OrderStatus | undefined;
  paymentStatus?: OrderPaymentStatus | undefined;
  source?: OrderSource | undefined;
  userId?: number | undefined;
  condition?: "all" | "active" | "inactive" | undefined;
};

export type OrderCardQueryDataT = Pick<
  Order,
  | "id"
  | "code"
  | "image"
  | "status"
  | "paymentStatus"
  | "paymentSubmissionDeadline"
  | "createdAt"
  | "totalPrice"
  | "customerAddress"
  | "customerName"
  | "customerPhone"
  | "customerNotes"
  | "cancelledReason"
  | "rejectedReason"
> & {
  orderItems: (Pick<OrderItem, "quantity" | "price"> & {
    productVariant: Pick<ProductVariant, "size"> & {
      images: { path: string }[];
      product: Pick<Product, "id" | "name" | "slug"> & {
        brand: Pick<Brand, "name">;
      };
    };
  })[];
  totalPaidAmount?: number;
  totalRefundAmount?: number;
};

export type MyOrderT = Omit<OrderCardQueryDataT, "orderItems"> & {
  orderItems: (Pick<OrderItem, "quantity" | "price"> & {
    size: number;
    image: string | null;
    product: {
      id: number;
      slug: string;
      name: string;
      brand: string;
    };
  })[];
};

export type MyOrderListResultT = {
  items: MyOrderT[];
  nextCursor: number | null;
};

export type PlaceOrderParams = {
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  customerNotes?: string;
  items: Array<{
    productVariantId: number | string;
    quantity: number | string;
  }>;
  userId: number | string;
  idempotencyKey: string;
  imageFilename?: string;
  imagePublicId?: string | null;
};

export type OrderCsvRowT = {
  order_code: string;
  created_at: string;
  customer_name: string;
  customer_phone: string;
  customer_email: string;
  customer_address: string;
  customer_notes: string;
  order_status: string;
  payment_status: string;
  source: string;
  total_price: string;
  order_items: string;
};
