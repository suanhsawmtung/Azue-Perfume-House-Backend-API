import { createHash } from "node:crypto";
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
import {
  CustomerPaymentService,
  buildCustomerPaymentFingerprint,
  normalizeCustomerPaymentNote,
} from "../../../src/services/payment/customer.service";

const lockedOrder = { id: 7, userId: 2, source: OrderSource.CUSTOMER, status: OrderStatus.PENDING };
const orderLookup = { id: 7, userId: 2, source: OrderSource.CUSTOMER, status: OrderStatus.PENDING };

const sha256Hex = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const screenshotBytesV1 = Buffer.from("identical-screenshot-bytes");
const screenshotBytesV2 = Buffer.from("different-screenshot-bytes");
const screenshotHashV1 = sha256Hex(screenshotBytesV1);
const screenshotHashV2 = sha256Hex(screenshotBytesV2);

const fingerprintOf = (overrides: Record<string, unknown> = {}) => ({
  orderCode: "AZUE-7",
  imageContentHash: screenshotHashV1,
  note: null,
  ...overrides,
});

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
      imageContentHash: screenshotHashV1,
      note: "  note  ",
      idempotencyKey: "key-1",
    });

    expect(res.success).toBe(true);
    expect(res.data.status).toBe(PaymentStatus.PENDING);
    expect(res.data.amount).toBeNull();
    expect(tx.payment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ amount: null, status: PaymentStatus.PENDING, note: "note", image: "img", imagePublicId: "pid" }),
    }));
  });

  it("rejects missing image", async () => {
    const svc = new CustomerPaymentService();
    await expect(svc.submitPayment({ orderCode: "AZUE-7", userId: 2, image: null, imagePublicId: null, imageContentHash: null, idempotencyKey: "k" })).rejects.toThrow();
  });

  it("rejects non-owner with 404", async () => {
    (findOrderRecordByCode as jest.Mock).mockResolvedValue({ id: 7, userId: 99, source: OrderSource.CUSTOMER, status: OrderStatus.PENDING });
    const svc = new CustomerPaymentService();
    await expect(svc.submitPayment({ orderCode: "AZUE-7", userId: 2, image: "img", imagePublicId: null, imageContentHash: screenshotHashV1, idempotencyKey: "k" })).rejects.toMatchObject({ status: 404 });
  });

  describe("idempotency replay cleanup", () => {
    it("returns original payment and deletes the duplicate upload when identical screenshot bytes are retried under new storage identifiers", async () => {
      const fingerprint = fingerprintOf();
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
        imageContentHash: screenshotHashV1,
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
      const fingerprint = fingerprintOf();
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
        imageContentHash: screenshotHashV1,
        note: null,
        idempotencyKey: "key-1",
      });

      expect(res.success).toBe(true);
      expect(res.data).toEqual(existingPayment);
      expect(deleteFileMock).toHaveBeenCalledWith("new-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-img.jpg", "order");
      expect(tx.payment.create).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith("R2 upload cleanup failed:", cleanupError);
      warnSpy.mockRestore();
    });

    it("replay does not delete the original payment image", async () => {
      const fingerprint = fingerprintOf();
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
        imageContentHash: screenshotHashV1,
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
      const fingerprint = fingerprintOf();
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
        imageContentHash: screenshotHashV1,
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
        imageContentHash: screenshotHashV1,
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
        imageContentHash: screenshotHashV1,
        note: null,
        idempotencyKey: "key-1",
      })).rejects.toThrow(dbError);
    });
  });

  describe("idempotency fingerprint (Stage 6.1)", () => {
    const existingPayment = { id: 99, status: PaymentStatus.PENDING, amount: null, image: "original-img.jpg", imagePublicId: "original-pid" };

    const setupExistingRecord = (requestHash: string) => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: { findUnique: jest.fn().mockResolvedValue(existingPayment), create: jest.fn() },
        idempotencyKey: { findUnique: jest.fn().mockResolvedValue({ id: 1, requestHash, resourceId: 99 }), create: jest.fn(), update: jest.fn() },
      };
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => cb(tx));
      return tx;
    };

    const mockDeleteFile = (impl: () => Promise<void> = () => Promise.resolve()) => {
      const deleteFileMock = jest.fn().mockImplementation(impl);
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));
      return deleteFileMock;
    };

    const submitRetry = (overrides: Record<string, unknown> = {}) => new CustomerPaymentService().submitPayment({
      orderCode: "AZUE-7",
      userId: 2,
      image: "retry-img.jpg",
      imagePublicId: "retry-pid",
      imageContentHash: screenshotHashV1,
      note: null,
      idempotencyKey: "key-1",
      ...overrides,
    } as any);

    it("D: normalizes notes consistently", () => {
      expect(normalizeCustomerPaymentNote("  paid  ")).toBe("paid");
      expect(normalizeCustomerPaymentNote("   ")).toBeNull();
      expect(normalizeCustomerPaymentNote("")).toBeNull();
      expect(normalizeCustomerPaymentNote(null)).toBeNull();
      expect(normalizeCustomerPaymentNote(undefined)).toBeNull();
      expect(normalizeCustomerPaymentNote()).toBeNull();
    });

    it("D: equivalent notes and content hashes produce the same fingerprint; different ones do not", () => {
      const base = buildCustomerPaymentFingerprint({ orderCode: "AZUE-7", imageContentHash: screenshotHashV1, note: "paid" });
      expect(Object.keys(base).sort()).toEqual(["imageContentHash", "note", "orderCode"]);
      expect(hashIdempotencyPayload(base)).toBe(hashIdempotencyPayload(
        buildCustomerPaymentFingerprint({ orderCode: "AZUE-7", imageContentHash: screenshotHashV1.toUpperCase(), note: "  paid  " }),
      ));
      expect(hashIdempotencyPayload(base)).not.toBe(hashIdempotencyPayload(
        buildCustomerPaymentFingerprint({ orderCode: "AZUE-7", imageContentHash: screenshotHashV1, note: "paid in full" }),
      ));
      expect(hashIdempotencyPayload(base)).not.toBe(hashIdempotencyPayload(
        buildCustomerPaymentFingerprint({ orderCode: "AZUE-7", imageContentHash: screenshotHashV2, note: "paid" }),
      ));
      expect(hashIdempotencyPayload(base)).not.toBe(hashIdempotencyPayload(
        buildCustomerPaymentFingerprint({ orderCode: "AZUE-8", imageContentHash: screenshotHashV1, note: "paid" }),
      ));
    });

    it("B: rejects different screenshot bytes with 409, creates no payment, and deletes the retry upload", async () => {
      const tx = setupExistingRecord(hashIdempotencyPayload(fingerprintOf()));
      const deleteFileMock = mockDeleteFile();

      await expect(submitRetry({ imageContentHash: screenshotHashV2 })).rejects.toMatchObject({ status: 409 });

      expect(tx.payment.create).not.toHaveBeenCalled();
      expect(deleteFileMock).toHaveBeenCalledTimes(1);
      expect(deleteFileMock).toHaveBeenCalledWith("retry-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-img.jpg", "order");
    });

    it("C: rejects a different normalized note with 409 and creates no payment", async () => {
      const tx = setupExistingRecord(hashIdempotencyPayload(fingerprintOf({ note: "first note" })));
      const deleteFileMock = mockDeleteFile();

      await expect(submitRetry({ note: "different note" })).rejects.toMatchObject({ status: 409 });

      expect(tx.payment.create).not.toHaveBeenCalled();
      expect(deleteFileMock).toHaveBeenCalledWith("retry-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-img.jpg", "order");
    });

    it("D: replays when the retry note differs only by surrounding whitespace", async () => {
      const tx = setupExistingRecord(hashIdempotencyPayload(fingerprintOf({ note: "paid" })));
      const deleteFileMock = mockDeleteFile();

      const res = await submitRetry({ note: "  paid  " });

      expect(res.success).toBe(true);
      expect(res.data).toEqual(existingPayment);
      expect(tx.payment.create).not.toHaveBeenCalled();
      expect(deleteFileMock).toHaveBeenCalledWith("retry-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-pid", "order");
    });

    it("E: still returns 409 when retry-upload cleanup fails on mismatch, without touching the original image", async () => {
      const tx = setupExistingRecord(hashIdempotencyPayload(fingerprintOf()));
      const cleanupError = new Error("R2 delete failed");
      const deleteFileMock = mockDeleteFile(() => Promise.reject(cleanupError));
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

      await expect(submitRetry({ imageContentHash: screenshotHashV2 })).rejects.toMatchObject({ status: 409 });

      expect(tx.payment.create).not.toHaveBeenCalled();
      expect(deleteFileMock).toHaveBeenCalledTimes(1);
      expect(deleteFileMock).toHaveBeenCalledWith("retry-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-pid", "order");
      expect(deleteFileMock).not.toHaveBeenCalledWith("original-img.jpg", "order");
      expect(warnSpy).toHaveBeenCalledWith("R2 upload cleanup failed:", cleanupError);
      warnSpy.mockRestore();
    });

    it("rejects a missing or malformed screenshot content hash with 400 before opening a transaction", async () => {
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      const svc = new CustomerPaymentService();

      await expect(svc.submitPayment({
        orderCode: "AZUE-7", userId: 2, image: "img.jpg", imagePublicId: "pid",
        imageContentHash: null, idempotencyKey: "key-1",
      })).rejects.toMatchObject({ status: 400 });
      await expect(svc.submitPayment({
        orderCode: "AZUE-7", userId: 2, image: "img.jpg", imagePublicId: "pid",
        imageContentHash: "not-a-sha256", idempotencyKey: "key-1",
      })).rejects.toMatchObject({ status: 400 });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe("concurrent same-key submissions (mocked transactions)", () => {
    it("F: creates exactly one payment when two identical submissions race", async () => {
      // Transactions are serialized through a mock mutex to model the
      // serialization the PostgreSQL order row lock and the (scope, key)
      // unique constraint provide in production. This mocked test does
      // NOT prove PostgreSQL row-lock behavior; no real database is used.
      const state: any = { payment: null, idempotency: null };
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ now: new Date("2026-12-01T00:00:00Z"), deadline: new Date("2026-12-02T00:00:00Z") }]),
        payment: {
          count: jest.fn().mockResolvedValue(0),
          create: jest.fn().mockImplementation(async ({ data }: any) => {
            state.payment = { id: 99, status: PaymentStatus.PENDING, amount: null, image: data.image, imagePublicId: data.imagePublicId, note: data.note };
            return state.payment;
          }),
          findUnique: jest.fn().mockImplementation(async () => state.payment),
        },
        idempotencyKey: {
          findUnique: jest.fn().mockImplementation(async () => state.idempotency),
          create: jest.fn().mockImplementation(async ({ data }: any) => {
            state.idempotency = { id: 1, requestHash: data.requestHash, resourceId: null };
            return state.idempotency;
          }),
          update: jest.fn().mockImplementation(async ({ data }: any) => {
            state.idempotency = { ...state.idempotency, ...data };
            return state.idempotency;
          }),
        },
      };
      let txQueue: Promise<unknown> = Promise.resolve();
      (prisma.$transaction as jest.Mock).mockImplementation((cb: any) => {
        const result = txQueue.then(() => cb(tx));
        txQueue = result.catch(() => undefined);
        return result;
      });
      (findOrderRecordByCode as jest.Mock).mockResolvedValue(orderLookup);
      (lockOrderForUpdate as jest.Mock).mockResolvedValue(lockedOrder);
      const deleteFileMock = jest.fn().mockResolvedValue(undefined);
      (StorageService as jest.Mock).mockImplementation(() => ({
        deleteFile: deleteFileMock,
        uploadFile: jest.fn(),
      }));

      const svc = new CustomerPaymentService();
      const submit = (image: string, imagePublicId: string, note: string) => svc.submitPayment({
        orderCode: "AZUE-7", userId: 2, image, imagePublicId,
        imageContentHash: screenshotHashV1, note, idempotencyKey: "key-1",
      });
      const [first, second] = await Promise.all([
        submit("first.jpg", "first-pid", "paid"),
        submit("second.jpg", "second-pid", "  paid  "),
      ]);

      expect(tx.payment.create).toHaveBeenCalledTimes(1);
      expect(first.data.id).toBe(99);
      expect(second.data.id).toBe(99);
      expect(lockOrderForUpdate).toHaveBeenCalledTimes(2);
      expect(deleteFileMock).toHaveBeenCalledTimes(1);
      const deletedIdentifier = deleteFileMock.mock.calls[0][0];
      expect(deletedIdentifier).not.toBe(state.payment.imagePublicId);
      expect(deletedIdentifier).not.toBe(state.payment.image);
    });
  });
});
