import { OrderSource, OrderStatus, PaymentMethod, PaymentStatus } from "@prisma/client";
import { hashIdempotencyPayload } from "../../../src/services/idempotency/idempotency.service";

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

describe("customer payment submission", () => {
  beforeEach(() => jest.clearAllMocks());

  it("creates a PENDING payment with null amount on valid submission", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
      payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 99, status: PaymentStatus.PENDING, amount: null, image: "img", imagePublicId: "pid" }) },
      idempotencyKey: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 1 }), update: jest.fn().mockResolvedValue({}) },
    };
    (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
    (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

    const svc = new CustomerPaymentService();
    const res = await svc.submitPayment({
      orderCode: "AZUE-7",
      userId: 2,
      image: "img",
      imagePublicId: "pid",
      note: "note",
      idempotencyKey: "key-1",
    });

    expect(res.success).toBe(true);
    expect(res.data.status).toBe(PaymentStatus.PENDING);
    expect(res.data.amount).toBeNull();
    expect(tx.payment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: null, status: PaymentStatus.PENDING, image: "img", imagePublicId: "pid" }),
    }));
  });

  it("rejects missing image", async () => {
    const svc = new CustomerPaymentService();
    await expect(svc.submitPayment({ orderCode: "AZUE-7", userId: 2, image: null, imagePublicId: null, idempotencyKey: "k" })).rejects.toThrow();
  });

  it("rejects non-owner with 404", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue({ id: 7, userId: 99, source: OrderSource.CUSTOMER, status: OrderStatus.PENDING });
    const svc = new CustomerPaymentService();
    await expect(svc.submitPayment({ orderCode: "AZUE-7", userId: 2, image: "img", imagePublicId: null, idempotencyKey: "k" })).rejects.toMatchObject({ status: 404 });
  });

  describe("idempotency replay cleanup", () => {
    it("returns original payment, deletes duplicate upload, and does not create another payment on successful replay", async () => {
      const fingerprint = {
        orderCode: "AZUE-7",
        image: "new-upload.jpg",
        imagePublicId: "new-pid",
        note: null,
      };
      const requestHash = hashIdempotencyPayload(fingerprint);
      const existingPayment = { id: 99, status: PaymentStatus.PENDING, amount: null, image: "original-img.jpg", imagePublicId: "original-pid" };

      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findUnique: jest.fn().mockResolvedValue(existingPayment), create: jest.fn() },
        idempotencyKey: { findUnique: jest.fn().mockResolvedValue({ id: 1, requestHash, resourceId: 99 }), create: jest.fn(), update: jest.fn() },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const deleteFileMock = jest.fn().mockResolvedValue(undefined);
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      const res = await svc.submitPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "new-upload.jpg",
        imagePublicId: "new-pid",
        note: null,
        idempotencyKey: "key-1",
      });

      expect(res.success).toBe(true);
      expect(res.data).toEqual(existingPayment);
      expect(tx.payment.findUnique).toHaveBeenCalledWith({ where: { id: 99 } });
      expect(tx.payment.create).not.toHaveBeenCalled();
      expect(deleteFileMock).toHaveBeenCalledWith("new-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-pid", "order");
    });

    it("replay cleanup failure logs warning but still returns original payment", async () => {
      const fingerprint = {
        orderCode: "AZUE-7",
        image: "new-upload.jpg",
        imagePublicId: "new-pid",
        note: null,
      };
      const requestHash = hashIdempotencyPayload(fingerprint);
      const existingPayment = { id: 99, status: PaymentStatus.PENDING, amount: null, image: "original-img.jpg", imagePublicId: "original-pid" };
      const cleanupError = new Error("R2 delete failed");

      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findUnique: jest.fn().mockResolvedValue(existingPayment), create: jest.fn() },
        idempotencyKey: { findUnique: jest.fn().mockResolvedValue({ id: 1, requestHash, resourceId: 99 }), create: jest.fn(), update: jest.fn() },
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
      const res = await svc.submitPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "new-upload.jpg",
        imagePublicId: "new-pid",
        note: null,
        idempotencyKey: "key-1",
      });

      expect(res.success).toBe(true);
      expect(res.data).toEqual(existingPayment);
      expect(deleteFileMock).toHaveBeenCalledWith("new-pid", "order");
      expect(warnSpy).toHaveBeenCalledWith("R2 upload cleanup failed:", cleanupError);
      warnSpy.mockRestore();
    });

    it("replay does not delete the original payment image", async () => {
      const fingerprint = {
        orderCode: "AZUE-7",
        image: "new-upload.jpg",
        imagePublicId: "new-pid",
        note: null,
      };
      const requestHash = hashIdempotencyPayload(fingerprint);
      const existingPayment = { id: 99, status: PaymentStatus.PENDING, amount: null, image: "original-img.jpg", imagePublicId: "original-pid" };

      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-01-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findUnique: jest.fn().mockResolvedValue(existingPayment), create: jest.fn() },
        idempotencyKey: { findUnique: jest.fn().mockResolvedValue({ id: 1, requestHash, resourceId: 99 }), create: jest.fn(), update: jest.fn() },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const deleteFileMock = jest.fn().mockResolvedValue(undefined);
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      await svc.submitPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "new-upload.jpg",
        imagePublicId: "new-pid",
        note: null,
        idempotencyKey: "key-1",
      });

      expect(deleteFileMock).toHaveBeenCalledTimes(1);
      expect(deleteFileMock).toHaveBeenCalledWith("new-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-img.jpg", "order");
    });
  });

  describe("replay after deadline", () => {
    it("returns original payment even when deadline has passed", async () => {
      const fingerprint = {
        orderCode: "AZUE-7",
        image: "new-upload.jpg",
        imagePublicId: "new-pid",
        note: null,
      };
      const requestHash = hashIdempotencyPayload(fingerprint);
      const existingPayment = { id: 99, status: PaymentStatus.PENDING, amount: null, image: "original-img.jpg", imagePublicId: "original-pid" };

      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-05T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findUnique: jest.fn().mockResolvedValue(existingPayment), create: jest.fn() },
        idempotencyKey: { findUnique: jest.fn().mockResolvedValue({ id: 1, requestHash, resourceId: 99 }), create: jest.fn(), update: jest.fn() },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const deleteFileMock = jest.fn().mockResolvedValue(undefined);
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      const res = await svc.submitPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "new-upload.jpg",
        imagePublicId: "new-pid",
        note: null,
        idempotencyKey: "key-1",
      });

      expect(res.success).toBe(true);
      expect(res.data).toEqual(existingPayment);
      expect(tx.payment.create).not.toHaveBeenCalled();
    });
  });

  describe("database transaction failure", () => {
    it("throws original error when payment creation fails so caller cleanup is triggered", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const dbError = new Error("Database connection failed");
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockRejectedValue(dbError) },
        idempotencyKey: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 1 }), update: jest.fn().mockResolvedValue({}) },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.submitPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "img.jpg",
        imagePublicId: "pid",
        note: null,
        idempotencyKey: "key-1",
      })).rejects.toThrow(dbError);
    });

    it("throws original error when idempotency record creation fails", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const dbError = new Error("Idempotency insert failed");
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { count: jest.fn().mockResolvedValue(0) },
        idempotencyKey: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockRejectedValue(dbError), update: jest.fn() },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));

      const svc = new CustomerPaymentService();
      await expect(svc.submitPayment({
        orderCode: "AZUE-7",
        userId: 2,
        image: "img.jpg",
        imagePublicId: "pid",
        note: null,
        idempotencyKey: "key-1",
      })).rejects.toThrow(dbError);
    });
  });
});
