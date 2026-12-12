const mockAdd = jest.fn();
const mockQueueClose = jest.fn();
const mockDisconnect = jest.fn();
const mockConnectionOn = jest.fn();

jest.mock("bullmq", () => ({
  Queue: jest.fn().mockImplementation(() => ({
    add: mockAdd,
    close: mockQueueClose,
  })),
}));

jest.mock("ioredis", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    on: mockConnectionOn,
    disconnect: mockDisconnect,
  })),
}));

type QueueModule =
  typeof import("../../../src/jobs/order-expiration.queue");

interface LoadedModules extends QueueModule {
  QueueCtor: jest.Mock;
  RedisCtor: jest.Mock;
}

// Fresh module registry per load so the queue/connection singletons reset
// between tests. Constructors must be re-required alongside the queue module
// to assert against the same mock instances it uses.
const loadAll = (): LoadedModules => {
  jest.resetModules();
  const queueModule = require(
    "../../../src/jobs/order-expiration.queue",
  ) as QueueModule;
  const QueueCtor = (require("bullmq") as { Queue: jest.Mock }).Queue;
  const RedisCtor = (require("ioredis") as { default: jest.Mock }).default;
  return { ...queueModule, QueueCtor, RedisCtor };
};

const orderId = 31;
const hour = 60 * 60 * 1000;

describe("order expiration queue", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAdd.mockResolvedValue({ id: `expire-order-${orderId}` });
    mockQueueClose.mockResolvedValue(undefined);
  });

  describe("calculateExpirationDelay", () => {
    it("returns the milliseconds until the deadline", () => {
      const { calculateExpirationDelay } = loadAll();
      const now = 1_700_000_000_000;
      const deadline = new Date(now + 2 * hour);

      expect(calculateExpirationDelay(deadline, now)).toBe(2 * hour);
    });

    it("clamps negative delays to zero", () => {
      const { calculateExpirationDelay } = loadAll();
      const now = 1_700_000_000_000;
      const pastDeadline = new Date(now - hour);

      expect(calculateExpirationDelay(pastDeadline, now)).toBe(0);
    });

    it("returns zero when the deadline is exactly now", () => {
      const { calculateExpirationDelay } = loadAll();
      const now = 1_700_000_000_000;

      expect(calculateExpirationDelay(new Date(now), now)).toBe(0);
    });
  });

  describe("orderExpirationJobId", () => {
    it("is deterministic per order", () => {
      const { orderExpirationJobId } = loadAll();

      expect(orderExpirationJobId(orderId)).toBe("expire-order-31");
      expect(orderExpirationJobId(32)).toBe("expire-order-32");
    });
  });

  describe("enqueueOrderExpiration", () => {
    it("enqueues exactly one delayed job with the order ID payload and deterministic jobId", async () => {
      const { enqueueOrderExpiration } = loadAll();
      const deadline = new Date(Date.now() + hour);
      const before = Date.now();

      const enqueued = await enqueueOrderExpiration({
        id: orderId,
        paymentSubmissionDeadline: deadline,
      });
      const after = Date.now();

      expect(enqueued).toBe(true);
      expect(mockAdd).toHaveBeenCalledTimes(1);
      const [jobName, data, options] = mockAdd.mock.calls[0];
      expect(jobName).toBe("expire-order");
      expect(data).toEqual({ orderId });
      expect(options.jobId).toBe("expire-order-31");
      expect(options.delay).toBeGreaterThanOrEqual(deadline.getTime() - after);
      expect(options.delay).toBeLessThanOrEqual(deadline.getTime() - before);
    });

    it("clamps the delay to zero when the persisted deadline is already past", async () => {
      const { enqueueOrderExpiration } = loadAll();

      const enqueued = await enqueueOrderExpiration({
        id: orderId,
        paymentSubmissionDeadline: new Date(Date.now() - hour),
      });

      expect(enqueued).toBe(true);
      expect(mockAdd.mock.calls[0][2].delay).toBe(0);
    });

    it("does not enqueue orders without a deadline", async () => {
      const { enqueueOrderExpiration } = loadAll();

      const enqueued = await enqueueOrderExpiration({
        id: orderId,
        paymentSubmissionDeadline: null,
      });

      expect(enqueued).toBe(false);
      expect(mockAdd).not.toHaveBeenCalled();
    });

    it("swallows enqueue failures and reports false without throwing", async () => {
      const { enqueueOrderExpiration } = loadAll();
      mockAdd.mockRejectedValueOnce(new Error("redis unavailable"));
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      await expect(
        enqueueOrderExpiration({
          id: orderId,
          paymentSubmissionDeadline: new Date(Date.now() + hour),
        }),
      ).resolves.toBe(false);

      expect(errorSpy).toHaveBeenCalled();
      expect(errorSpy.mock.calls[0][0]).toContain("order 31");
      errorSpy.mockRestore();
    });

    it("creates the queue and dedicated connection only once", async () => {
      const { enqueueOrderExpiration, getOrderExpirationQueue, QueueCtor, RedisCtor } =
        loadAll();

      await enqueueOrderExpiration({
        id: orderId,
        paymentSubmissionDeadline: new Date(Date.now() + hour),
      });
      await enqueueOrderExpiration({
        id: 32,
        paymentSubmissionDeadline: new Date(Date.now() + hour),
      });

      expect(RedisCtor).toHaveBeenCalledTimes(1);
      expect(RedisCtor).toHaveBeenCalledWith(expect.any(String), {
        maxRetriesPerRequest: null,
      });
      expect(QueueCtor).toHaveBeenCalledTimes(1);
      expect(QueueCtor).toHaveBeenCalledWith(
        "order-expiration",
        expect.objectContaining({
          connection: expect.objectContaining({ on: expect.any(Function) }),
          defaultJobOptions: {
            attempts: 5,
            backoff: { type: "exponential", delay: 5000 },
            removeOnComplete: { count: 1000 },
            removeOnFail: false,
          },
        }),
      );
      expect(getOrderExpirationQueue()).toBe(getOrderExpirationQueue());
    });
  });

  describe("closeOrderExpirationQueue", () => {
    it("closes the queue and disconnects the dedicated connection", async () => {
      const { enqueueOrderExpiration, closeOrderExpirationQueue } = loadAll();

      await enqueueOrderExpiration({
        id: orderId,
        paymentSubmissionDeadline: new Date(Date.now() + hour),
      });
      await closeOrderExpirationQueue();

      expect(mockQueueClose).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
    });

    it("is a no-op when the queue was never initialized", async () => {
      const { closeOrderExpirationQueue } = loadAll();

      await expect(closeOrderExpirationQueue()).resolves.toBeUndefined();

      expect(mockQueueClose).not.toHaveBeenCalled();
      expect(mockDisconnect).not.toHaveBeenCalled();
    });

    it("is safe to call repeatedly", async () => {
      const { enqueueOrderExpiration, closeOrderExpirationQueue } = loadAll();

      await enqueueOrderExpiration({
        id: orderId,
        paymentSubmissionDeadline: new Date(Date.now() + hour),
      });
      await closeOrderExpirationQueue();
      await closeOrderExpirationQueue();

      expect(mockQueueClose).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
    });

    it("allows re-initialization after close", async () => {
      const { enqueueOrderExpiration, closeOrderExpirationQueue } = loadAll();

      await enqueueOrderExpiration({
        id: orderId,
        paymentSubmissionDeadline: new Date(Date.now() + hour),
      });
      await closeOrderExpirationQueue();
      await enqueueOrderExpiration({
        id: 32,
        paymentSubmissionDeadline: new Date(Date.now() + hour),
      });

      expect(mockAdd).toHaveBeenCalledTimes(2);
      expect(mockAdd.mock.calls[1][2].jobId).toBe("expire-order-32");
    });
  });
});
