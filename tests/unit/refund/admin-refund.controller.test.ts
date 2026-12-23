const mockCreateRefund = jest.fn();
const mockDeleteRefund = jest.fn();
const mockGetRefundDetail = jest.fn();
const mockUpdateRefund = jest.fn();

jest.mock("../../../src/services/refund/admin.service", () => ({
  AdminRefundService: jest.fn().mockImplementation(() => ({
    createRefund: mockCreateRefund,
    deleteRefund: mockDeleteRefund,
    getRefundDetail: mockGetRefundDetail,
    updateRefund: mockUpdateRefund,
  })),
}));

import { validationResult } from "express-validator";
import {
  createRefund,
  getRefundDetail,
  updateRefund,
  voidRefund,
} from "../../../src/controllers/admin/refund.controller";
import {
  createRefundValidation,
  voidRefundValidation,
} from "../../../src/validations/refund.validation";

const adminId = 42;
const refundId = 101;

const makeRes = () => {
  const res: any = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return res;
};

const runValidation = async (chains: any[], body: any) => {
  const req: any = { body };
  for (const chain of chains) {
    await chain.run(req);
  }
  return { req, result: validationResult(req) };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockCreateRefund.mockResolvedValue({
    success: true,
    data: { id: refundId, status: "SUCCESS" },
    message: "Refund created successfully.",
  });
  mockDeleteRefund.mockResolvedValue({
    success: true,
    data: null,
    message: "Refund deleted/voided successfully.",
  });
  mockGetRefundDetail.mockResolvedValue({
    success: true,
    data: { id: refundId, status: "SUCCESS" },
    message: null,
  });
  mockUpdateRefund.mockResolvedValue({
    success: true,
    data: { id: refundId, status: "SUCCESS" },
    message: "Refund updated successfully.",
  });
});

describe("admin refund controller", () => {
  describe("createRefund", () => {
    it("returns 401 and does not call the service when userId is missing", async () => {
      const req: any = {
        userId: undefined,
        body: { orderCode: "AZUE-5", amount: 40, reason: "test" },
      };
      const res = makeRes();
      const next = jest.fn();

      await createRefund(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toMatchObject({ status: 401 });
      expect(mockCreateRefund).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalledWith(201);
    });

    it("passes the request body and authenticated userId to the service", async () => {
      const body = { orderCode: "AZUE-5", amount: "40", reason: "Numeric string" };
      const req: any = { userId: adminId, body };
      const res = makeRes();
      const next = jest.fn();

      await createRefund(req, res, next);

      // Body is passed through with uploaded image fields attached; numeric-string
      // normalization is the service's job; authenticated ID is injected separately.
      expect(mockCreateRefund).toHaveBeenCalledTimes(1);
      expect(mockCreateRefund).toHaveBeenCalledWith(
        { ...body, image: null, imagePublicId: null },
        adminId,
      );
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledTimes(1);
      expect(next).not.toHaveBeenCalled();
    });

    it("never reads createdById/voidedById from the request body", async () => {
      const req: any = {
        userId: adminId,
        body: { orderCode: "AZUE-5", amount: 40, createdById: 999 },
      };
      const res = makeRes();
      const next = jest.fn();

      await createRefund(req, res, next);

      expect(mockCreateRefund).toHaveBeenCalledWith(
        expect.objectContaining({ orderCode: "AZUE-5" }),
        adminId
      );
      // The injected authenticated ID is the second argument, never the body value.
      expect(mockCreateRefund.mock.calls[0][1]).toBe(adminId);
      expect(mockCreateRefund.mock.calls[0][1]).not.toBe(999);
    });
  });

  describe("voidRefund", () => {
    it("returns 401 and does not call the service when userId is missing", async () => {
      const req: any = {
        userId: undefined,
        params: { id: String(refundId) },
        body: { voidReason: "Incorrect refund amount" },
      };
      const res = makeRes();
      const next = jest.fn();

      await voidRefund(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toMatchObject({ status: 401 });
      expect(mockDeleteRefund).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalledWith(200);
    });

    it("passes the refund id, voidReason, and authenticated voidById to the service", async () => {
      const req: any = {
        userId: adminId,
        params: { id: String(refundId) },
        body: { voidReason: "Incorrect refund amount" },
      };
      const res = makeRes();
      const next = jest.fn();

      await voidRefund(req, res, next);

      expect(mockDeleteRefund).toHaveBeenCalledTimes(1);
      expect(mockDeleteRefund).toHaveBeenCalledWith(refundId, {
        voidReason: "Incorrect refund amount",
        voidById: adminId,
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(next).not.toHaveBeenCalled();
    });

    it("never accepts voidedById/createdById from the request body", async () => {
      const req: any = {
        userId: adminId,
        params: { id: String(refundId) },
        body: { voidReason: "Bad refund", voidedById: 999, createdById: 999 },
      };
      const res = makeRes();
      const next = jest.fn();

      await voidRefund(req, res, next);

      const params = mockDeleteRefund.mock.calls[0][1];
      expect(params.voidById).toBe(adminId);
      expect(params.voidedById).toBeUndefined();
      expect(params.createdById).toBeUndefined();
      expect(params.voidById).not.toBe(999);
    });

    it("returns 400 for a non-numeric refund id", async () => {
      const req: any = {
        userId: adminId,
        params: { id: "abc" },
        body: { voidReason: "Bad refund" },
      };
      const res = makeRes();
      const next = jest.fn();

      await voidRefund(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toMatchObject({ status: 400 });
      expect(mockDeleteRefund).not.toHaveBeenCalled();
    });

    it.each([
      ["non-numeric \"abc\"", "abc"],
      ["decimal \"1.5\"", "1.5"],
      ["zero \"0\"", "0"],
      ["negative \"-3\"", "-3"],
    ])("rejects %s refund id with 400 and does not call the service", async (_label, id) => {
      const req: any = {
        userId: adminId,
        params: { id },
        body: { voidReason: "Bad refund" },
      };
      const res = makeRes();
      const next = jest.fn();

      await voidRefund(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toMatchObject({ status: 400 });
      expect(mockDeleteRefund).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalledWith(200);
    });

    it("accepts a valid positive integer refund id", async () => {
      const req: any = {
        userId: adminId,
        params: { id: String(refundId) },
        body: { voidReason: "Bad refund" },
      };
      const res = makeRes();
      const next = jest.fn();

      await voidRefund(req, res, next);

      expect(mockDeleteRefund).toHaveBeenCalledTimes(1);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe("getRefundDetail / updateRefund refund ID validation", () => {
    const invalidIds: [string, string][] = [
      ["non-numeric \"abc\"", "abc"],
      ["decimal \"1.5\"", "1.5"],
      ["zero \"0\"", "0"],
      ["negative \"-3\"", "-3"],
    ];

    it.each(invalidIds)("getRefundDetail rejects %s id with 400 and does not call the service", async (_label, id) => {
      const req: any = { params: { id } };
      const res = makeRes();
      const next = jest.fn();

      await getRefundDetail(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toMatchObject({ status: 400 });
      expect(mockGetRefundDetail).not.toHaveBeenCalled();
    });

    it("getRefundDetail accepts a valid positive integer id", async () => {
      const req: any = { params: { id: String(refundId) } };
      const res = makeRes();
      const next = jest.fn();

      await getRefundDetail(req, res, next);

      expect(mockGetRefundDetail).toHaveBeenCalledTimes(1);
      expect(mockGetRefundDetail).toHaveBeenCalledWith(refundId);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(next).not.toHaveBeenCalled();
    });

    it.each(invalidIds)("updateRefund rejects %s id with 400 and does not call the service", async (_label, id) => {
      const req: any = { params: { id }, body: { reason: "x" } };
      const res = makeRes();
      const next = jest.fn();

      await updateRefund(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0]).toMatchObject({ status: 400 });
      expect(mockUpdateRefund).not.toHaveBeenCalled();
    });

    it("updateRefund accepts a valid positive integer id", async () => {
      const req: any = { params: { id: String(refundId) }, body: { reason: "x" } };
      const res = makeRes();
      const next = jest.fn();

      await updateRefund(req, res, next);

      expect(mockUpdateRefund).toHaveBeenCalledTimes(1);
      expect(mockUpdateRefund).toHaveBeenCalledWith(refundId, { reason: "x" });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(next).not.toHaveBeenCalled();
    });
  });
});

describe("refund validations", () => {
  describe("voidRefundValidation", () => {
    it.each([
      ["empty string", ""],
      ["missing", undefined],
    ])("rejects %s voidReason", async (_label, voidReason) => {
      const { result } = await runValidation(voidRefundValidation, { voidReason });

      expect(result.isEmpty()).toBe(false);
      const messages = result.array().map((e) => e.msg);
      expect(messages).toContain("Void reason is required.");
    });

    it("rejects whitespace-only voidReason (trims to empty, then fails length)", async () => {
      const { result } = await runValidation(voidRefundValidation, {
        voidReason: "   ",
      });

      expect(result.isEmpty()).toBe(false);
      const messages = result.array().map((e) => e.msg);
      expect(messages).toContain(
        "Void reason must be between 1 and 500 characters."
      );
    });

    it("rejects a voidReason longer than 500 characters", async () => {
      const { result } = await runValidation(voidRefundValidation, {
        voidReason: "x".repeat(501),
      });

      expect(result.isEmpty()).toBe(false);
    });

    it("accepts a valid voidReason and trims it", async () => {
      const { req, result } = await runValidation(voidRefundValidation, {
        voidReason: "  Incorrect refund amount  ",
      });

      expect(result.isEmpty()).toBe(true);
      expect(req.body.voidReason).toBe("Incorrect refund amount");
    });

    it("accepts a voidReason of exactly 500 characters", async () => {
      const { result } = await runValidation(voidRefundValidation, {
        voidReason: "x".repeat(500),
      });

      expect(result.isEmpty()).toBe(true);
    });
  });

  describe("createRefundValidation", () => {
    const baseBody = { orderCode: "AZUE-5", reason: "test" };

    it.each([
      ["numeric string \"40\"", "40"],
      ["numeric string \"40.50\"", "40.50"],
      ["number 40", 40],
    ])("accepts %s amount", async (_label, amount) => {
      const { result } = await runValidation(createRefundValidation, {
        ...baseBody,
        amount,
      });

      expect(result.isEmpty()).toBe(true);
    });

    it.each([
      ["zero", 0],
      ["negative number", -5],
      ["negative string", "-5"],
      ["non-numeric string", "abc"],
      ["missing", undefined],
    ])("rejects %s amount", async (_label, amount) => {
      const { result } = await runValidation(createRefundValidation, {
        ...baseBody,
        amount,
      });

      expect(result.isEmpty()).toBe(false);
    });
  });
});
