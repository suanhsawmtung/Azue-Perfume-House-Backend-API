import { PaymentStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));
jest.mock("../../../src/services/payment/payment.helpers", () => ({
  findPaymentById: jest.fn(),
  updatePaymentRecord: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { findPaymentById, updatePaymentRecord } from "../../../src/services/payment/payment.helpers";
import { AdminPaymentService } from "../../../src/services/payment/admin.service";

const service = new AdminPaymentService();

const buildPayment = (overrides: Record<string, unknown> = {}) => ({
  id: 101,
  orderId: 5,
  method: "BANK_TRANSFER",
  amount: 50,
  status: PaymentStatus.SUCCESS,
  reference: null,
  note: null,
  paidAt: null,
  image: null,
  imagePublicId: null,
  voidedAt: null,
  voidedById: null,
  voidReason: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
  ...overrides,
});

const updatedPayment = buildPayment({
  image: "payment.jpg",
  imagePublicId: "pid-1",
  voidReason: "corrected amount",
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe("AdminPaymentService.updatePayment", () => {
  it("does not persist image/imagePublicId on update (proof image is immutable)", async () => {
    (findPaymentById as jest.Mock).mockResolvedValue(buildPayment());
    (updatePaymentRecord as jest.Mock).mockResolvedValue(buildPayment());

    await service.updatePayment(101, {
      note: "updated note",
      image: "payment.jpg",
      imagePublicId: "pid-1",
    } as any);

    expect(updatePaymentRecord).toHaveBeenCalledWith(101, {
      note: "updated note",
    });
  });

  it("updates voidReason when the payment is VOIDED", async () => {
    (findPaymentById as jest.Mock).mockResolvedValue(
      buildPayment({ status: PaymentStatus.VOIDED }),
    );
    (updatePaymentRecord as jest.Mock).mockResolvedValue(updatedPayment);

    await service.updatePayment(101, { voidReason: "corrected amount" });

    expect(updatePaymentRecord).toHaveBeenCalledWith(101, {
      voidReason: "corrected amount",
    });
  });

  it("ignores voidReason when the payment is not VOIDED", async () => {
    (findPaymentById as jest.Mock).mockResolvedValue(
      buildPayment({ status: PaymentStatus.SUCCESS }),
    );
    (updatePaymentRecord as jest.Mock).mockResolvedValue(buildPayment());

    await service.updatePayment(101, { voidReason: "should be ignored" });

    expect(updatePaymentRecord).toHaveBeenCalledWith(101, {});
  });

  it("does not include voidReason in the update data when not provided", async () => {
    (findPaymentById as jest.Mock).mockResolvedValue(
      buildPayment({ status: PaymentStatus.VOIDED }),
    );
    (updatePaymentRecord as jest.Mock).mockResolvedValue(updatedPayment);

    await service.updatePayment(101, { note: "new note" });

    const arg = (updatePaymentRecord as jest.Mock).mock.calls[0][1];
    expect(arg).not.toHaveProperty("voidReason");
    expect(arg.note).toBe("new note");
  });
});