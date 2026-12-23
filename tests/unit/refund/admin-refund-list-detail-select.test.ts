jest.mock("../../../src/lib/prisma", () => ({
  prisma: { refund: { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() } },
}));

import { prisma } from "../../../src/lib/prisma";
import { AdminRefundService } from "../../../src/services/refund/admin.service";

const safeUser = {
  id: 4,
  firstName: "John",
  lastName: "Smith",
  username: "john",
  email: "john@example.com",
};

const makeRefund = (overrides: Record<string, unknown> = {}) => ({
  id: 90,
  orderId: 8,
  amount: 30,
  reason: "Damaged item",
  image: "refund-90.jpg",
  imagePublicId: "refund-90-pid",
  voidedAt: null,
  voidedById: null,
  voidReason: null,
  createdAt: new Date("2026-12-02T10:00:00Z"),
  updatedAt: new Date("2026-12-02T10:00:00Z"),
  deletedAt: null,
  status: "SUCCESS",
  order: {
    id: 8,
    code: "AZUE-8",
    status: "DONE",
    paymentStatus: "REFUNDED",
    totalPrice: 100,
    userId: 4,
    user: safeUser,
  },
  voidedBy: safeUser,
  ...overrides,
});

describe("AdminRefundService list/detail selects", () => {
  beforeEach(() => jest.clearAllMocks());

  it("returns supported image fields, order code, and safe voidedBy for list", async () => {
    (prisma.refund.findMany as jest.Mock).mockResolvedValue([makeRefund()]);
    (prisma.refund.count as jest.Mock).mockResolvedValue(1);

    const result = await new AdminRefundService().listRefunds({ limit: 10 } as any);

    expect(result.success).toBe(true);
    const item = result.data.items[0];
    expect(item.image).toBe("refund-90.jpg");
    expect(item.imagePublicId).toBe("refund-90-pid");
    expect(item.order.code).toBe("AZUE-8");
    expect(item.order.user).toEqual(safeUser);
    expect(item.voidedBy).toEqual(safeUser);
  });

  it("returns supported image fields, order code, and safe voidedBy for detail", async () => {
    (prisma.refund.findFirst as jest.Mock).mockResolvedValue(
      makeRefund({ voidedById: 4 })
    );

    const result = await new AdminRefundService().getRefundDetail(90);

    const item = result.data;
    expect(item.image).toBe("refund-90.jpg");
    expect(item.imagePublicId).toBe("refund-90-pid");
    expect(item.order.code).toBe("AZUE-8");
    expect(item.voidedBy).toEqual(safeUser);
    expect(item.voidedBy).not.toHaveProperty("password");
    expect(item.voidedBy).not.toHaveProperty("password");
  });

  it("allows voidedBy to be null", async () => {
    (prisma.refund.findMany as jest.Mock).mockResolvedValue([
      makeRefund({ voidedBy: null, voidedById: null }),
    ]);
    (prisma.refund.count as jest.Mock).mockResolvedValue(1);

    const result = await new AdminRefundService().listRefunds({ limit: 10 } as any);

    expect(result.data.items[0].voidedBy).toBeNull();
  });

  it("preserves pagination and filtering", async () => {
    (prisma.refund.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.refund.count as jest.Mock).mockResolvedValue(0);

    const result = await new AdminRefundService().listRefunds({
      limit: 4,
      offset: 8,
      search: "AZUE",
      status: "VOIDED",
    } as any);

    expect(result.data.currentPage).toBe(3);
    expect(result.data.pageSize).toBe(4);
    expect(prisma.refund.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          deletedAt: null,
          status: "VOIDED",
          OR: expect.any(Array),
        }),
        take: 4,
        skip: 8,
      })
    );
  });

  it("never selects sensitive user fields in the Prisma query", async () => {
    (prisma.refund.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.refund.count as jest.Mock).mockResolvedValue(0);

    await new AdminRefundService().listRefunds({ limit: 10 } as any);

    const select = (prisma.refund.findMany as jest.Mock).mock.calls[0][0].select;
    expect(select.order.select.user.select).not.toHaveProperty("password");
    expect(select.voidedBy.select).not.toHaveProperty("password");
    expect(Object.keys(select.order.select.user.select).sort()).toEqual(
      ["email", "firstName", "id", "lastName", "username"].sort()
    );
    expect(Object.keys(select.voidedBy.select).sort()).toEqual(
      ["email", "firstName", "id", "lastName", "username"].sort()
    );
  });
});