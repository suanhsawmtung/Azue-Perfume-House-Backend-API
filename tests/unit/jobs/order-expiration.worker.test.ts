const mockWorkerClose = jest.fn();
const mockWorkerOn = jest.fn();
const mockWaitUntilReady = jest.fn();
const mockDisconnect = jest.fn();
const mockConnectionOn = jest.fn();
const mockExpireOrderIfNeeded = jest.fn();

jest.mock("bullmq", () => ({
  Worker: jest.fn().mockImplementation(() => ({
    on: mockWorkerOn,
    close: mockWorkerClose,
    waitUntilReady: mockWaitUntilReady,
  })),
}));

jest.mock("ioredis", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    on: mockConnectionOn,
    disconnect: mockDisconnect,
  })),
}));

jest.mock(
  "../../../src/services/order/order-expiration.service",
  () => ({
    expireOrderIfNeeded: mockExpireOrderIfNeeded,
  }),
);

type WorkerModule =
  typeof import("../../../src/jobs/order-expiration.worker");

interface LoadedModules extends WorkerModule {
  WorkerCtor: jest.Mock;
  RedisCtor: jest.Mock;
}

const loadAll = (): LoadedModules => {
  jest.resetModules();
  const workerModule = require(
    "../../../src/jobs/order-expiration.worker",
  ) as WorkerModule;
  const WorkerCtor = (require("bullmq") as { Worker: jest.Mock }).Worker;
  const RedisCtor = (require("ioredis") as { default: jest.Mock }).default;
  return { ...workerModule, WorkerCtor, RedisCtor };
};

const flushTicks = async (times = 10) => {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const orderId = 31;

const makeJob = (data: unknown) => ({ data }) as any;

beforeEach(() => {
  jest.clearAllMocks();
  mockWorkerClose.mockResolvedValue(undefined);
  mockWaitUntilReady.mockResolvedValue(undefined);
  mockExpireOrderIfNeeded.mockResolvedValue({ expired: true, orderId });
});

describe("order expiration worker", () => {
  describe("processor", () => {
    it("delegates a valid orderId to the shared expiration service", async () => {
      const { expireOrderJobProcessor } = loadAll();

      await expireOrderJobProcessor(makeJob({ orderId }));

      expect(mockExpireOrderIfNeeded).toHaveBeenCalledTimes(1);
      expect(mockExpireOrderIfNeeded).toHaveBeenCalledWith(orderId);
    });

    it.each([
      ["missing orderId", {}],
      ["zero", { orderId: 0 }],
      ["negative", { orderId: -3 }],
      ["decimal", { orderId: 1.5 }],
      ["numeric string", { orderId: "31" }],
      ["NaN", { orderId: NaN }],
      ["null data", null],
      ["undefined data", undefined],
    ])("rejects job with %s payload and does not call the service", async (_label, data) => {
      const { expireOrderJobProcessor } = loadAll();

      await expect(expireOrderJobProcessor(makeJob(data))).rejects.toThrow(
        /Invalid expire-order job payload/,
      );

      expect(mockExpireOrderIfNeeded).not.toHaveBeenCalled();
    });

    it("propagates service failures so BullMQ retries the job", async () => {
      const { expireOrderJobProcessor } = loadAll();
      const failure = new Error("database unavailable");
      mockExpireOrderIfNeeded.mockRejectedValue(failure);

      await expect(expireOrderJobProcessor(makeJob({ orderId }))).rejects.toBe(
        failure,
      );
    });

    it("logs skipped outcomes with the order ID and reason", async () => {
      const { expireOrderJobProcessor } = loadAll();
      mockExpireOrderIfNeeded.mockResolvedValue({
        expired: false,
        orderId,
        reason: "PAYMENT_ALREADY_SUBMITTED",
      });
      const logSpy = jest
        .spyOn(console, "log")
        .mockImplementation(() => undefined);

      await expireOrderJobProcessor(makeJob({ orderId }));

      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining("31"),
      );
      expect(logSpy.mock.calls[0][0]).toContain("PAYMENT_ALREADY_SUBMITTED");
      logSpy.mockRestore();
    });
  });

  describe("lifecycle", () => {
    it("constructs the Worker on the order-expiration queue with a dedicated connection", async () => {
      const { startOrderExpirationWorker, WorkerCtor, RedisCtor } = loadAll();

      await startOrderExpirationWorker();

      expect(RedisCtor).toHaveBeenCalledTimes(1);
      expect(RedisCtor).toHaveBeenCalledWith(expect.any(String), {
        maxRetriesPerRequest: null,
      });
      expect(WorkerCtor).toHaveBeenCalledTimes(1);
      expect(WorkerCtor).toHaveBeenCalledWith(
        "order-expiration",
        expect.any(Function),
        {
          connection: expect.objectContaining({ on: expect.any(Function) }),
        },
      );
    });

    it("registers the expire-order processor with the Worker", async () => {
      const { startOrderExpirationWorker, WorkerCtor, expireOrderJobProcessor } =
        loadAll();

      await startOrderExpirationWorker();

      const processor = WorkerCtor.mock.calls[0][1];
      expect(processor).toBe(expireOrderJobProcessor);
    });

    it("starting twice returns the same Worker without constructing another", async () => {
      const { startOrderExpirationWorker, WorkerCtor } = loadAll();

      const first = await startOrderExpirationWorker();
      const second = await startOrderExpirationWorker();

      expect(second).toBe(first);
      expect(WorkerCtor).toHaveBeenCalledTimes(1);
    });

    it("resolves only after waitUntilReady succeeds", async () => {
      const { startOrderExpirationWorker } = loadAll();

      const worker = await startOrderExpirationWorker();

      expect(mockWaitUntilReady).toHaveBeenCalledTimes(1);
      expect(worker).toBeDefined();
    });

    it("rejects when readiness fails, tears down partial state, and allows a clean retry", async () => {
      const { startOrderExpirationWorker, WorkerCtor } = loadAll();
      const readinessError = new Error("redis connection refused");
      mockWaitUntilReady.mockRejectedValueOnce(readinessError);

      await expect(startOrderExpirationWorker()).rejects.toBe(readinessError);

      // Partially initialized Worker/connection must not be left behind.
      expect(mockWorkerClose).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);

      // A subsequent start constructs a fresh Worker and can succeed.
      const worker = await startOrderExpirationWorker();
      expect(worker).toBeDefined();
      expect(WorkerCtor).toHaveBeenCalledTimes(2);
    });

    it("does not start a new Worker while failed-start cleanup is still running", async () => {
      const { startOrderExpirationWorker, WorkerCtor, RedisCtor } = loadAll();
      const readinessError = new Error("redis connection refused");
      mockWaitUntilReady.mockRejectedValueOnce(readinessError);

      // Pause the failed attempt's cleanup inside worker.close().
      let releaseWorkerClose: () => void = () => undefined;
      mockWorkerClose.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseWorkerClose = resolve;
          }),
      );

      const firstStart = startOrderExpirationWorker();
      const firstRejection = expect(firstStart).rejects.toBe(readinessError);

      // Readiness fails and cleanup is now paused in worker.close().
      await flushTicks();
      expect(mockWorkerClose).toHaveBeenCalledTimes(1);
      expect(WorkerCtor).toHaveBeenCalledTimes(1);
      expect(RedisCtor).toHaveBeenCalledTimes(1);

      // A concurrent startup during cleanup must join the in-flight
      // attempt — it may not construct a Worker or touch resources yet.
      const concurrentStart = startOrderExpirationWorker();
      expect(concurrentStart).toBe(firstStart);
      await flushTicks();
      expect(WorkerCtor).toHaveBeenCalledTimes(1);
      expect(RedisCtor).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).not.toHaveBeenCalled();

      // Release cleanup; both callers observe the same failure.
      releaseWorkerClose();
      await firstRejection;
      await expect(concurrentStart).rejects.toBe(readinessError);

      // Retry now succeeds with a fresh Worker/connection. The old
      // cleanup disconnected exactly one (old) connection — ordered
      // before the new connection was created — so the active Worker
      // is untouched and exactly one Worker remains open.
      const retryWorker = await startOrderExpirationWorker();
      expect(retryWorker).toBeDefined();
      expect(WorkerCtor).toHaveBeenCalledTimes(2);
      expect(RedisCtor).toHaveBeenCalledTimes(2);
      expect(mockWorkerClose).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
      expect(mockDisconnect.mock.invocationCallOrder[0]).toBeLessThan(
        RedisCtor.mock.invocationCallOrder[1],
      );
    });

    it("queues a start requested while shutdown is pending behind teardown", async () => {
      const {
        startOrderExpirationWorker,
        closeOrderExpirationWorker,
        WorkerCtor,
        RedisCtor,
      } = loadAll();

      const firstStartPromise = startOrderExpirationWorker();
      const firstWorker = await firstStartPromise;
      expect(WorkerCtor).toHaveBeenCalledTimes(1);

      // Pause the shutdown inside worker.close().
      let releaseWorkerClose: () => void = () => undefined;
      mockWorkerClose.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseWorkerClose = resolve;
          }),
      );

      const closing = closeOrderExpirationWorker();

      // Requested synchronously after close() — i.e. while the shutdown
      // is still queued, before its task executes. The stale cached
      // promise must not be returned.
      const restartStart = startOrderExpirationWorker();
      expect(restartStart).not.toBe(firstStartPromise);

      // A second start in the same window dedupes onto the fresh attempt.
      expect(startOrderExpirationWorker()).toBe(restartStart);

      // Shutdown reaches the paused close; no new Worker/connection yet.
      await flushTicks();
      expect(mockWorkerClose).toHaveBeenCalledTimes(1);
      expect(WorkerCtor).toHaveBeenCalledTimes(1);
      expect(RedisCtor).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).not.toHaveBeenCalled();

      // Release shutdown: the queued start initializes a fresh Worker
      // and connection, and the old teardown (exactly one disconnect,
      // ordered before the new connection) cannot touch them.
      releaseWorkerClose();
      await closing;

      const secondWorker = await restartStart;
      expect(secondWorker).toBeDefined();
      expect(secondWorker).not.toBe(firstWorker);
      expect(WorkerCtor).toHaveBeenCalledTimes(2);
      expect(RedisCtor).toHaveBeenCalledTimes(2);
      expect(mockWorkerClose).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
      expect(mockDisconnect.mock.invocationCallOrder[0]).toBeLessThan(
        RedisCtor.mock.invocationCallOrder[1],
      );
    });

    it("handles Worker-level error events without throwing", async () => {
      const { startOrderExpirationWorker } = loadAll();
      await startOrderExpirationWorker();

      const errorCall = mockWorkerOn.mock.calls.find(
        (call: any[]) => call[0] === "error",
      );
      expect(errorCall).toBeDefined();

      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      expect(() => errorCall[1](new Error("connection lost"))).not.toThrow();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toContain("Order expiration worker error");
      expect(errorSpy.mock.calls[0][1]).toBe("connection lost");
      errorSpy.mockRestore();
    });

    it("attaches error and failed listeners exactly once across repeated starts", async () => {
      const { startOrderExpirationWorker } = loadAll();

      await startOrderExpirationWorker();
      await startOrderExpirationWorker();

      const events = mockWorkerOn.mock.calls.map((call: any[]) => call[0]);
      expect(events.filter((e: string) => e === "error")).toHaveLength(1);
      expect(events.filter((e: string) => e === "failed")).toHaveLength(1);
    });

    it("closes the Worker and disconnects its dedicated connection", async () => {
      const { startOrderExpirationWorker, closeOrderExpirationWorker } =
        loadAll();

      await startOrderExpirationWorker();
      await closeOrderExpirationWorker();

      expect(mockWorkerClose).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
    });

    it("close is safe when never started and safe to repeat", async () => {
      const { closeOrderExpirationWorker } = loadAll();

      await expect(closeOrderExpirationWorker()).resolves.toBeUndefined();
      await expect(closeOrderExpirationWorker()).resolves.toBeUndefined();

      expect(mockWorkerClose).not.toHaveBeenCalled();
      expect(mockDisconnect).not.toHaveBeenCalled();
    });

    it("repeated close after start closes only once", async () => {
      const { startOrderExpirationWorker, closeOrderExpirationWorker } =
        loadAll();

      await startOrderExpirationWorker();
      await closeOrderExpirationWorker();
      await closeOrderExpirationWorker();

      expect(mockWorkerClose).toHaveBeenCalledTimes(1);
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
    });

    it("allows restart after close", async () => {
      const {
        startOrderExpirationWorker,
        closeOrderExpirationWorker,
        WorkerCtor,
      } = loadAll();

      await startOrderExpirationWorker();
      await closeOrderExpirationWorker();
      await startOrderExpirationWorker();

      expect(WorkerCtor).toHaveBeenCalledTimes(2);
    });
  });
});
