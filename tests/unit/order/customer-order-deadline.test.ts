import { OrderPaymentStatus, OrderSource, OrderStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: {
    order: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
  },
}));
jest.mock("../../../src/services/user/user.helpers", () => ({ findUserById: jest.fn() }));
jest.mock("../../../src/jobs/order-expiration.queue", () => ({
  enqueueOrderExpiration: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { OrderService } from "../../../src/services/order/order.service";

const deadline = new Date("2026-12-14T00:00:00.000Z");

const makeOrderRow = (overrides: Record<string, unknown> = {}) => ({
  id: 31,
  code: "AZUE31",
  image: null,
  status: OrderStatus.PENDING,
  paymentStatus: OrderPaymentStatus.UNPAID,
  paymentSubmissionDeadline: deadline,
  createdAt: new Date("2026-12-13T00:00:00.000Z"),
  totalPrice: 75,
  customerAddress: "Address",
  customerName: "Customer",
  customerNotes: null,
  customerPhone: "0912345678",
  cancelledReason: null,
  rejectedReason: null,
  payments: [],
  refunds: [],
  orderItems: [
    {
      quantity: 1,
      price: 75,
      productVariant: {
        size: 50,
        images: [{ path: "perfume.jpg" }],
        product: {
          id: 1,
          name: "Perfume",
          slug: "perfume",
          brand: { name: "AZUE" },
        },
      },
    },
  ],
  ...overrides,
});

const findManyMock = prisma.order.findMany as jest.Mock;
const countMock = prisma.order.count as jest.Mock;

describe("customer order list paymentSubmissionDeadline", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    countMock.mockResolvedValue(1);
  });

  it("includes the persisted deadline and selects it from the database", async () => {
    findManyMock.mockResolvedValue([makeOrderRow()]);

    const result = await new OrderService().listMyOrders(9, {});

    expect(result.data.items).toHaveLength(1);
    expect(result.data.items[0].paymentSubmissionDeadline).toEqual(deadline);
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          paymentSubmissionDeadline: true,
        }),
      }),
    );
  });

  it("represents a null persisted deadline as null", async () => {
    findManyMock.mockResolvedValue([
      makeOrderRow({ paymentSubmissionDeadline: null }),
    ]);

    const result = await new OrderService().listMyOrders(9, {});

    expect(result.data.items).toHaveLength(1);
    expect(result.data.items[0]).toHaveProperty(
      "paymentSubmissionDeadline",
      null,
    );
  });

  it("scopes the query to the requesting customer and CUSTOMER source orders", async () => {
    findManyMock.mockResolvedValue([makeOrderRow()]);

    await new OrderService().listMyOrders(9, {});

    const expectedWhere = {
      AND: expect.arrayContaining([
        { deletedAt: null },
        { source: OrderSource.CUSTOMER },
        { userId: 9 },
      ]),
    };
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: expectedWhere }),
    );
    expect(countMock).toHaveBeenCalledWith({ where: expectedWhere });
  });

  it("preserves the cursor pagination envelope and totals", async () => {
    findManyMock.mockResolvedValue([
      makeOrderRow({ id: 33 }),
      makeOrderRow({ id: 32 }),
      makeOrderRow({ id: 31 }),
    ]);
    countMock.mockResolvedValue(5);

    const result = await new OrderService().listMyOrders(9, { limit: 2 });

    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ take: 3 }),
    );
    expect(result.success).toBe(true);
    expect(result.message).toBeNull();
    expect(Object.keys(result.data).sort()).toEqual([
      "items",
      "nextCursor",
      "totalCount",
    ]);
    expect(result.data.items).toHaveLength(2);
    expect(result.data.items.map((item) => item.id)).toEqual([33, 32]);
    expect(result.data.nextCursor).toBe(32);
    expect(result.data.totalCount).toBe(5);
    expect(result.data.items[0].paymentSubmissionDeadline).toEqual(deadline);
  });
});
