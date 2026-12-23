import { RefundStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));
jest.mock("../../../src/services/refund/refund.helpers", () => ({
  findRefundById: jest.fn(),
  updateRefundRecord: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { findRefundById, updateRefundRecord } from "../../../src/services/refund/refund.helpers";
import { AdminRefundService } from "../../../src/services/refund/admin.service";

const service = new AdminRefundService();

const buildRefund = (overrides: Record<string, unknown> = {}) => ({
  id: 101,
  orderId: 5,
  amount: 40,
  reason: "original reason",
  image: null,
  imagePublicId: null,
  status: RefundStatus.SUCCESS,
  voidedAt: null,
  voidedById: null,
  voidReason: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
  ...overrides,
});

const updatedRefund = buildRefund({ status: RefundStatus.VOIDED, voidReason: "new reason" });

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.$transaction as jest.Mock).mockImplementation(async (cb: any) => cb({}));
});

describe("AdminRefundService.updateRefund", () => {
  it("does not persist image/imagePublicId on update (evidence image is immutable)", async () => {
    (findRefundById as jest.Mock).mockResolvedValue(buildRefund());
    (updateRefundRecord as jest.Mock).mockResolvedValue(buildRefund());

    await service.updateRefund(101, {
      reason: "updated",
      image: "refund.jpg",
      imagePublicId: "pid-1",
    } as any);

    expect(updateRefundRecord).toHaveBeenCalledWith(101, {
      reason: "updated",
    });
  });

  it("updates voidReason when the refund is VOIDED", async () => {
    (findRefundById as jest.Mock).mockResolvedValue(
      buildRefund({ status: RefundStatus.VOIDED }),
    );
    (updateRefundRecord as jest.Mock).mockResolvedValue(updatedRefund);

    await service.updateRefund(101, { voidReason: "wrong amount" });

    expect(updateRefundRecord).toHaveBeenCalledWith(101, {
      reason: null,
      voidReason: "wrong amount",
    });
  });

  it("ignores voidReason when the refund is not VOIDED", async () => {
    (findRefundById as jest.Mock).mockResolvedValue(
      buildRefund({ status: RefundStatus.SUCCESS }),
    );
    (updateRefundRecord as jest.Mock).mockResolvedValue(buildRefund());

    await service.updateRefund(101, { voidReason: "should be ignored" });

    expect(updateRefundRecord).toHaveBeenCalledWith(101, {
      reason: null,
    });
  });

  it("does not include voidReason in the update data when not provided", async () => {
    (findRefundById as jest.Mock).mockResolvedValue(
      buildRefund({ status: RefundStatus.VOIDED }),
    );
    (updateRefundRecord as jest.Mock).mockResolvedValue(updatedRefund);

    await service.updateRefund(101, { reason: "only reason" });

    const arg = (updateRefundRecord as jest.Mock).mock.calls[0][1];
    expect(arg).not.toHaveProperty("voidReason");
  });
});