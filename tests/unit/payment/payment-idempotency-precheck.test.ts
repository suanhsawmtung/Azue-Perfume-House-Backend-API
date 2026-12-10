import { OrderSource, OrderStatus } from "@prisma/client";

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { idempotencyKey: { findUnique: jest.fn() } },
}));
jest.mock("../../../src/services/order/order.helpers", () => ({
  findOrderRecordByCode: jest.fn(),
}));
jest.mock("../../../src/services/idempotency/idempotency.service", () => ({
  findIdempotencyRecord: jest.fn(),
}));

import { prisma } from "../../../src/lib/prisma";
import { findOrderRecordByCode } from "../../../src/services/order/order.helpers";
import { findIdempotencyRecord } from "../../../src/services/idempotency/idempotency.service";
import { paymentIdempotencyPreCheck } from "../../../src/middlewares/payment-idempotency-precheck";

const mockReq = (overrides: Record<string, unknown> = {}) => ({
  get: jest.fn(),
  params: { code: "AZUE-7" },
  ...overrides,
}) as any;

const mockRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
}) as any;

const mockNext = jest.fn();

async function callMiddleware(req: any, res: any, next: any) {
  try {
    await paymentIdempotencyPreCheck(req, res, next);
    return { error: null, response: res };
  } catch (error: any) {
    return { error, response: res };
  }
}

describe("payment idempotency pre-check middleware", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockNext.mockClear();
  });

  it("throws 400 when Idempotency-Key header is missing", async () => {
    const req = mockReq({ get: jest.fn().mockReturnValue(undefined) });
    const res = mockRes();

    const result = await callMiddleware(req, res, mockNext);

    expect(result.error).toMatchObject({ status: 400, code: "Error_Invalid" });
    expect(mockNext).not.toHaveBeenCalled();
  });

  it("throws 404 for non-owner without leaking order existence", async () => {
    const req = mockReq({
      get: jest.fn().mockReturnValue("key-1"),
      userId: 2,
    });
    const res = mockRes();
    (findOrderRecordByCode as jest.Mock).mockResolvedValue({
      id: 7,
      userId: 99,
      source: OrderSource.CUSTOMER,
      status: OrderStatus.PENDING,
    });

    const result = await callMiddleware(req, res, mockNext);

    expect(result.error).toMatchObject({ status: 404, code: "Error_NotFound" });
    expect(mockNext).not.toHaveBeenCalled();
    expect(findIdempotencyRecord).not.toHaveBeenCalled();
  });

  it("passes through to Multer for a valid owner request (safe fallback)", async () => {
    const req = mockReq({
      get: jest.fn().mockReturnValue("key-1"),
      userId: 2,
    });
    const res = mockRes();
    (findOrderRecordByCode as jest.Mock).mockResolvedValue({
      id: 7,
      userId: 2,
      source: OrderSource.CUSTOMER,
      status: OrderStatus.PENDING,
    });
    (findIdempotencyRecord as jest.Mock).mockResolvedValue(null);

    await paymentIdempotencyPreCheck(req, res, mockNext);

    expect(mockNext).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("passes through when a completed idempotency record exists (cannot verify image before Multer)", async () => {
    const req = mockReq({
      get: jest.fn().mockReturnValue("key-1"),
      userId: 2,
    });
    const res = mockRes();
    (findOrderRecordByCode as jest.Mock).mockResolvedValue({
      id: 7,
      userId: 2,
      source: OrderSource.CUSTOMER,
      status: OrderStatus.PENDING,
    });
    (findIdempotencyRecord as jest.Mock).mockResolvedValue({
      id: 1,
      key: "key-1",
      scope: "PAYMENT_SUBMISSION",
      status: "COMPLETED",
      resourceId: 99,
    });

    await paymentIdempotencyPreCheck(req, res, mockNext);

    expect(mockNext).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("does not mark idempotency record as completed in pre-check", async () => {
    const req = mockReq({
      get: jest.fn().mockReturnValue("key-1"),
      userId: 2,
    });
    const res = mockRes();
    (findOrderRecordByCode as jest.Mock).mockResolvedValue({
      id: 7,
      userId: 2,
      source: OrderSource.CUSTOMER,
      status: OrderStatus.PENDING,
    });
    (findIdempotencyRecord as jest.Mock).mockResolvedValue(null);

    await paymentIdempotencyPreCheck(req, res, mockNext);

    expect(findIdempotencyRecord).toHaveBeenCalledWith(
      prisma,
      "key-1",
      "PAYMENT_SUBMISSION",
    );
    expect(mockNext).toHaveBeenCalledTimes(1);
  });

  it("throws 404 when order does not exist", async () => {
    const req = mockReq({
      get: jest.fn().mockReturnValue("key-1"),
      userId: 2,
    });
    const res = mockRes();
    (findOrderRecordByCode as jest.Mock).mockResolvedValue(null);

    const result = await callMiddleware(req, res, mockNext);

    expect(result.error).toMatchObject({ status: 404, code: "Error_NotFound" });
    expect(mockNext).not.toHaveBeenCalled();
    expect(findIdempotencyRecord).not.toHaveBeenCalled();
  });

  it("passes through when idempotency key lookup returns IN_PROGRESS record", async () => {
    const req = mockReq({
      get: jest.fn().mockReturnValue("key-1"),
      userId: 2,
    });
    const res = mockRes();
    (findOrderRecordByCode as jest.Mock).mockResolvedValue({
      id: 7,
      userId: 2,
      source: OrderSource.CUSTOMER,
      status: OrderStatus.PENDING,
    });
    (findIdempotencyRecord as jest.Mock).mockResolvedValue({
      id: 1,
      key: "key-1",
      scope: "PAYMENT_SUBMISSION",
      status: "IN_PROGRESS",
      resourceId: null,
    });

    await paymentIdempotencyPreCheck(req, res, mockNext);

    expect(mockNext).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });
});
