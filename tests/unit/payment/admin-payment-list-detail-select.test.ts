jest.mock("../../../src/lib/prisma", () => ({
  prisma: { payment: { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() } },
}));

import { prisma } from "../../../src/lib/prisma";
import { AdminPaymentService } from "../../../src/services/payment/admin.service";

const safeUser = {
  id: 3,
  firstName: "Jane",
  lastName: "Doe",
  username: "jane",
  email: "jane@example.com",
};

const makePayment = (overrides: Record<string, unknown> = {}) => ({
  id: 50,
  orderId: 7,
  method: "BANK_TRANSFER",
  amount: 75.5,
  status: "SUCCESS",
  reference: "ref-50",
  note: null,
  image: "proof-50.jpg",
  imagePublicId: "proof-50-pid",
  paidAt: new Date("2026-12-01T10:00:00Z"),
  voidedAt: null,
  voidedById: null,
  voidReason: null,
  createdAt: new Date("2026-12-01T09:00:00Z"),
  updatedAt: new Date("2026-12-01T10:00:00Z"),
  deletedAt: null,
  order: {
    id: 7,
    code: "AZUE-7",
    status: "ACCEPTED",
    paymentStatus: "PAID",
    totalPrice: 100,
    userId: 3,
    user: safeUser,
  },
  voidedBy: safeUser,
  ...overrides,
});

describe("AdminPaymentService list/detail selects", () => {
  beforeEach(() => jest.clearAllMocks());

  it("returns image fields, order code, and safe voidedBy for list", async () => {
    (prisma.payment.findMany as jest.Mock).mockResolvedValue([makePayment()]);
    (prisma.payment.count as jest.Mock).mockResolvedValue(1);

    const result = await new AdminPaymentService().listPayments({ limit: 10 } as any);

    expect(result.success).toBe(true);
    const item = result.data.items[0];
    expect(item.image).toBe("proof-50.jpg");
    expect(item.imagePublicId).toBe("proof-50-pid");
    expect(item.order.code).toBe("AZUE-7");
    expect(item.order.user).toEqual(safeUser);
    expect(item.voidedBy).toEqual(safeUser);
    expect(item).not.toHaveProperty("order.password");
  });

  it("returns image fields, order code, and safe voidedBy for detail", async () => {
    (prisma.payment.findFirst as jest.Mock).mockResolvedValue(
      makePayment({ voidedById: 3 })
    );

    const result = await new AdminPaymentService().getPaymentDetail(50);

    const item = result.data;
    expect(item.image).toBe("proof-50.jpg");
    expect(item.imagePublicId).toBe("proof-50-pid");
    expect(item.order.code).toBe("AZUE-7");
    expect(item.voidedBy).toEqual(safeUser);
    expect(item.voidedBy).not.toHaveProperty("password");
    expect(item.voidedBy).not.toHaveProperty("emailVerifiedAt");
  });

  it("allows voidedBy to be null", async () => {
    (prisma.payment.findMany as jest.Mock).mockResolvedValue([
      makePayment({ voidedBy: null, voidedById: null }),
    ]);
    (prisma.payment.count as jest.Mock).mockResolvedValue(1);

    const result = await new AdminPaymentService().listPayments({ limit: 10 } as any);

    expect(result.data.items[0].voidedBy).toBeNull();
  });

  it("preserves pagination and filtering", async () => {
    (prisma.payment.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.payment.count as jest.Mock).mockResolvedValue(0);

    const result = await new AdminPaymentService().listPayments({
      limit: 5,
      offset: 10,
      search: "AZUE",
      method: "CASH",
      status: "PENDING",
    } as any);

    expect(result.data.currentPage).toBe(3);
    expect(result.data.pageSize).toBe(5);
    expect(prisma.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          deletedAt: null,
          method: "CASH",
          status: "PENDING",
          OR: expect.any(Array),
        }),
        take: 5,
        skip: 10,
      })
    );
  });

  it("never selects sensitive user fields in the Prisma query", async () => {
    (prisma.payment.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.payment.count as jest.Mock).mockResolvedValue(0);

    await new AdminPaymentService().listPayments({ limit: 10 } as any);

    const select = (prisma.payment.findMany as jest.Mock).mock.calls[0][0].select;
    expect(select.order.select.user.select).not.toHaveProperty("password");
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