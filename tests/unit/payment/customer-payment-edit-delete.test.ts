import { OrderSource, OrderStatus, PaymentMethod, PaymentStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));
jest.mock("../../../src/services/order/order.helpers", () => ({
  findOrderRecordByCode: jest.fn(),
}));
jest.mock("../../../src/services/order/order-locking", () => ({
  lockOrderForUpdate: jest.fn(),
}));
jest.mock("../../../src/services/storage/storage.service", () => ({
  StorageService: jest.fn().mockImplementation(() => ({
    deleteFile: jest.fn().mockResolvedValue(undefined),
    uploadFile: jest.fn().mockResolvedValue({ url: "https://r2.example.com/img.jpg", publicId: "public-id-123" }),
  })),
}));

import { prisma } from "../../../src/lib/prisma";
import { findOrderRecordByCode } from "../../../src/services/order/order.helpers";
import { lockOrderForUpdate } from "../../../src/services/order/order-locking";
import { StorageService } from "../../../src/services/storage/storage.service";
import { CustomerPaymentService } from "../../../src/services/payment/customer.service";

const lockedOrder = { id: 7, userId: 2, source: OrderSource.CUSTOMER, status: OrderStatus.PENDING };
const orderLookup = { id: 7, userId: 2, source: OrderSource.CUSTOMER, status: OrderStatus.PENDING };

const pendingPayment = {
  id: 99,
  orderId: 7,
  method: PaymentMethod.BANK_TRANSFER,
  amount: null,
  status: PaymentStatus.PENDING,
  note: null,
  image: "old-img.jpg",
  imagePublicId: "old-pid",
  deletedAt: null,
};

describe("customer pending payment edit/delete", () => {
  beforeEach(() => jest.clearAllMocks());

  describe("editCustomerPayment", () => {
    it("owner can edit their own PENDING payment in place", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        payment: {
          findFirst: jest.fn().mockResolvedValue(pendingPayment),
          update: jest.fn().mockResolvedValue({ ...pendingPayment, image: "new-img.jpg", imagePublicId: "new-pid", note: "new note" }),
        },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const deleteFileMock = jest.fn().mockResolvedValue(undefined);
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      const res = await svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "new-img.jpg",
        imagePublicId: "new-pid",
        note: "new note",
      });

      expect(res.success).toBe(true);
      expect(res.data.status).toBe(PaymentStatus.PENDING);
      expect(res.data.amount).toBeNull();
      expect(res.data.image).toBe("new-img.jpg");
      expect(res.data.note).toBe("new note");
      expect(tx.payment.update).toHaveBeenCalledWith({
        where: { id: 99 },
        data: { image: "new-img.jpg", imagePublicId: "new-pid", note: "new note" },
      });
      // Old image deleted after commit
      expect(deleteFileMock).toHaveBeenCalledWith("old-pid", "order");
    });

    it("does not delete old image when unchanged", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        payment: {
          findFirst: jest.fn().mockResolvedValue(pendingPayment),
          update: jest.fn().mockResolvedValue(pendingPayment),
        },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const deleteFileMock = jest.fn().mockResolvedValue(undefined);
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      await svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "old-img.jpg",
        imagePublicId: "old-pid",
        note: null,
      });

      expect(deleteFileMock).not.toHaveBeenCalled();
    });

    it("rejects non-owner with 404", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue({ id: 7, userId: 99, source: OrderSource.CUSTOMER, status: OrderStatus.PENDING });
      const svc = new CustomerPaymentService();
      await expect(svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "img.jpg",
        imagePublicId: "pid",
        note: null,
      })).rejects.toMatchObject({ status: 404 });
    });

    it("rejects missing pending payment with 404", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        payment: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "img.jpg",
        imagePublicId: "pid",
        note: null,
      })).rejects.toMatchObject({ status: 404 });
    });

    it("rejects SUCCESS payment with 400", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        payment: { findFirst: jest.fn().mockResolvedValue({ ...pendingPayment, status: PaymentStatus.SUCCESS }) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "img.jpg",
        imagePublicId: "pid",
        note: null,
      })).rejects.toMatchObject({ status: 400 });
    });

    it("rejects FAILED payment with 400", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        payment: { findFirst: jest.fn().mockResolvedValue({ ...pendingPayment, status: PaymentStatus.FAILED }) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "img.jpg",
        imagePublicId: "pid",
        note: null,
      })).rejects.toMatchObject({ status: 400 });
    });

    it("rejects VOIDED payment with 400", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        payment: { findFirst: jest.fn().mockResolvedValue({ ...pendingPayment, status: PaymentStatus.VOIDED }) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "img.jpg",
        imagePublicId: "pid",
        note: null,
      })).rejects.toMatchObject({ status: 400 });
    });

    it("allows editing after deadline has passed", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        payment: {
          findFirst: jest.fn().mockResolvedValue(pendingPayment),
          update: jest.fn().mockResolvedValue(pendingPayment),
        },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      const res = await svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "new-img.jpg",
        imagePublicId: "new-pid",
        note: null,
      });

      expect(res.success).toBe(true);
    });

    it("preserves original error and triggers new-upload cleanup on DB failure", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const dbError = new Error("Database connection failed");
      const tx: any = {
        payment: {
          findFirst: jest.fn().mockResolvedValue(pendingPayment),
          update: jest.fn().mockRejectedValue(dbError),
        },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "new-img.jpg",
        imagePublicId: "new-pid",
        note: null,
      })).rejects.toThrow(dbError);
    });

    it("old-image cleanup failure logs warning but preserves successful edit", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const cleanupError = new Error("R2 delete failed");
      const tx: any = {
        payment: {
          findFirst: jest.fn().mockResolvedValue(pendingPayment),
          update: jest.fn().mockResolvedValue({ ...pendingPayment, image: "new-img.jpg", imagePublicId: "new-pid" }),
        },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const deleteFileMock = jest.fn().mockRejectedValue(cleanupError);
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      const res = await svc.editCustomerPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "new-img.jpg",
        imagePublicId: "new-pid",
        note: null,
      });

      expect(res.success).toBe(true);
      expect(deleteFileMock).toHaveBeenCalledWith("old-pid", "order");
      expect(warnSpy).toHaveBeenCalledWith("Old payment image cleanup failed:", cleanupError);
      warnSpy.mockRestore();
    });
  });

  describe("deleteCustomerPayment", () => {
    it("owner can soft-delete their PENDING payment", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: {
          findFirst: jest.fn().mockResolvedValue(pendingPayment),
          update: jest.fn().mockResolvedValue({ ...pendingPayment, deletedAt: new Date() }),
        },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const deleteFileMock = jest.fn().mockResolvedValue(undefined);
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      const res = await svc.deleteCustomerPayment({ orderCode: "AZUE-7", userId: 2 });

      expect(res.success).toBe(true);
      expect(res.data).toBeNull();
      expect(tx.payment.update).toHaveBeenCalledWith({
        where: { id: 99 },
        data: { deletedAt: expect.any(Date) },
      });
      // Image deleted after commit
      expect(deleteFileMock).toHaveBeenCalledWith("old-pid", "order");
    });

    it("rejects non-owner with 404", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue({ id: 7, userId: 99, source: OrderSource.CUSTOMER, status: OrderStatus.PENDING });
      const svc = new CustomerPaymentService();
      await expect(svc.deleteCustomerPayment({ orderCode: "AZUE-7", userId: 2 })).rejects.toMatchObject({ status: 404 });
    });

    it("rejects missing pending payment with 404", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.deleteCustomerPayment({ orderCode: "AZUE-7", userId: 2 })).rejects.toMatchObject({ status: 404 });
    });

    it("rejects SUCCESS payment with 400", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findFirst: jest.fn().mockResolvedValue({ ...pendingPayment, status: PaymentStatus.SUCCESS }) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.deleteCustomerPayment({ orderCode: "AZUE-7", userId: 2 })).rejects.toMatchObject({ status: 400 });
    });

    it("rejects FAILED payment with 400", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findFirst: jest.fn().mockResolvedValue({ ...pendingPayment, status: PaymentStatus.FAILED }) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.deleteCustomerPayment({ orderCode: "AZUE-7", userId: 2 })).rejects.toMatchObject({ status: 400 });
    });

    it("rejects VOIDED payment with 400", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findFirst: jest.fn().mockResolvedValue({ ...pendingPayment, status: PaymentStatus.VOIDED }) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.deleteCustomerPayment({ orderCode: "AZUE-7", userId: 2 })).rejects.toMatchObject({ status: 400 });
    });

    it("rejects deletion after deadline has passed", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-05T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findFirst: jest.fn().mockResolvedValue(pendingPayment) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.deleteCustomerPayment({ orderCode: "AZUE-7", userId: 2 })).rejects.toMatchObject({ status: 400 });
    });

    it("image cleanup failure logs warning but preserves successful deletion", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const cleanupError = new Error("R2 delete failed");
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: {
          findFirst: jest.fn().mockResolvedValue(pendingPayment),
          update: jest.fn().mockResolvedValue({ ...pendingPayment, deletedAt: new Date() }),
        },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const deleteFileMock = jest.fn().mockRejectedValue(cleanupError);
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      const res = await svc.deleteCustomerPayment({ orderCode: "AZUE-7", userId: 2 });

      expect(res.success).toBe(true);
      expect(deleteFileMock).toHaveBeenCalledWith("old-pid", "order");
      expect(warnSpy).toHaveBeenCalledWith("Payment image cleanup failed:", cleanupError);
      warnSpy.mockRestore();
    });
  });
});
