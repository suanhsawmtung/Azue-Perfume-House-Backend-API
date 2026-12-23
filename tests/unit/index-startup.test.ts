const mockListen = jest.fn();
const mockServerClose = jest.fn();
const mockQuit = jest.fn();
const mockConnectRedis = jest.fn();
const mockStartWorker = jest.fn();
const mockCloseWorker = jest.fn();
const mockCloseQueue = jest.fn();
const mockStartCronJobs = jest.fn();
const mockStopCronJobs = jest.fn();

let mockRedisReady = true;
let mockRedisIsOpen = true;

jest.mock("../../src/app", () => ({
  app: { listen: mockListen },
}));

jest.mock("../../src/config/redis", () => ({
  __esModule: true,
  default: {
    get isReady() {
      return mockRedisReady;
    },
    get isOpen() {
      return mockRedisIsOpen;
    },
    quit: mockQuit,
  },
  connectRedis: mockConnectRedis,
}));

jest.mock("../../src/jobs/order-expiration.worker", () => ({
  startOrderExpirationWorker: mockStartWorker,
  closeOrderExpirationWorker: mockCloseWorker,
}));

jest.mock("../../src/jobs/order-expiration.queue", () => ({
  closeOrderExpirationQueue: mockCloseQueue,
}));

jest.mock("../../src/jobs", () => ({
  startCronJobs: mockStartCronJobs,
  stopCronJobs: mockStopCronJobs,
}));

let exitSpy: jest.SpyInstance;
let logSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

const listenersBefore = () => ({
  SIGINT: new Set(process.listeners("SIGINT")),
  SIGTERM: new Set(process.listeners("SIGTERM")),
});

const removeAddedListeners = (before: ReturnType<typeof listenersBefore>) => {
  (["SIGINT", "SIGTERM"] as const).forEach((signal) => {
    process
      .listeners(signal)
      .filter((listener) => !before[signal].has(listener))
      .forEach((listener) => process.removeListener(signal, listener));
  });
};

let preLoadListeners: ReturnType<typeof listenersBefore>;

beforeEach(() => {
  jest.clearAllMocks();
  jest.resetModules();
  mockRedisReady = true;
  mockRedisIsOpen = true;
  preLoadListeners = listenersBefore();

  mockServerClose.mockImplementation((cb?: () => void) => {
    if (cb) cb();
  });
  mockListen.mockImplementation(() => ({ close: mockServerClose }));
  mockConnectRedis.mockResolvedValue(undefined);
  mockQuit.mockResolvedValue(undefined);
  mockCloseWorker.mockResolvedValue(undefined);
  mockCloseQueue.mockResolvedValue(undefined);
  mockStartCronJobs.mockImplementation(() => undefined);
  mockStopCronJobs.mockResolvedValue(undefined);
  mockStartWorker.mockResolvedValue({});

  exitSpy = jest
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  removeAddedListeners(preLoadListeners);
  exitSpy.mockRestore();
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

const loadIndex = async () => {
  require("../../src/index");
  await flush();
};

const addedListener = (signal: "SIGINT" | "SIGTERM") => {
  const added = process
    .listeners(signal)
    .filter((listener) => !preLoadListeners[signal].has(listener));
  expect(added).toHaveLength(1);
  return added[0] as () => Promise<void>;
};

const expectShutdownOrder = () => {
  expect(mockStopCronJobs).toHaveBeenCalledTimes(1);
  expect(mockCloseWorker).toHaveBeenCalledTimes(1);
  expect(mockCloseQueue).toHaveBeenCalledTimes(1);
  expect(mockQuit).toHaveBeenCalledTimes(1);

  const stopCronOrder = mockStopCronJobs.mock.invocationCallOrder[0];
  const closeWorkerOrder = mockCloseWorker.mock.invocationCallOrder[0];
  const closeQueueOrder = mockCloseQueue.mock.invocationCallOrder[0];
  const quitOrder = mockQuit.mock.invocationCallOrder[0];
  expect(stopCronOrder).toBeLessThan(closeWorkerOrder);
  expect(closeWorkerOrder).toBeLessThan(closeQueueOrder);
  expect(closeQueueOrder).toBeLessThan(quitOrder);
};

describe("application startup readiness gate (index.ts)", () => {
  it("binds HTTP only after Redis readiness, then Worker readiness, then cron activation", async () => {
    await loadIndex();

    expect(mockConnectRedis).toHaveBeenCalledTimes(1);
    expect(mockStartWorker).toHaveBeenCalledTimes(1);
    expect(mockStartCronJobs).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledTimes(1);

    const connectOrder = mockConnectRedis.mock.invocationCallOrder[0];
    const workerOrder = mockStartWorker.mock.invocationCallOrder[0];
    const cronOrder = mockStartCronJobs.mock.invocationCallOrder[0];
    const listenOrder = mockListen.mock.invocationCallOrder[0];
    expect(connectOrder).toBeLessThan(workerOrder);
    expect(workerOrder).toBeLessThan(cronOrder);
    expect(cronOrder).toBeLessThan(listenOrder);

    expect(mockServerClose).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockStopCronJobs).not.toHaveBeenCalled();
    expect(mockCloseWorker).not.toHaveBeenCalled();
    expect(mockQuit).not.toHaveBeenCalled();
  });

  it("never starts HTTP or the Worker when Redis connection rejects", async () => {
    mockConnectRedis.mockRejectedValue(
      new Error("redis connection refused"),
    );

    await loadIndex();

    expect(mockStartWorker).not.toHaveBeenCalled();
    expect(mockStartCronJobs).not.toHaveBeenCalled();
    expect(mockListen).not.toHaveBeenCalled();
    expectShutdownOrder();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("never starts HTTP when Redis resolves but is not ready", async () => {
    // connectRedis() swallows connection errors, so a resolved call with
    // isReady=false must still be treated as a fatal readiness failure.
    mockRedisReady = false;

    await loadIndex();

    expect(mockConnectRedis).toHaveBeenCalledTimes(1);
    expect(mockStartWorker).not.toHaveBeenCalled();
    expect(mockStartCronJobs).not.toHaveBeenCalled();
    expect(mockListen).not.toHaveBeenCalled();
    expectShutdownOrder();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("never starts HTTP when Worker readiness fails, and cleans up in order", async () => {
    mockStartWorker.mockRejectedValue(new Error("redis connection refused"));

    await loadIndex();

    expect(mockConnectRedis.mock.invocationCallOrder[0]).toBeLessThan(
      mockStartWorker.mock.invocationCallOrder[0],
    );
    expect(mockListen).not.toHaveBeenCalled();
    // Cron is never activated when a dependency is not ready, and the
    // fatal shutdown still stops it (no-op) before Worker teardown.
    expect(mockStartCronJobs).not.toHaveBeenCalled();
    expect(mockServerClose).not.toHaveBeenCalled();
    expectShutdownOrder();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("graceful shutdown closes HTTP, stops cron, then Worker → Queue → Redis, exactly once", async () => {
    await loadIndex();
    expect(mockListen).toHaveBeenCalledTimes(1);

    const onSigint = addedListener("SIGINT");
    await onSigint();
    await flush();

    expect(mockServerClose).toHaveBeenCalledTimes(1);
    expectShutdownOrder();
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(
      mockServerClose.mock.invocationCallOrder[0],
    ).toBeLessThan(mockStopCronJobs.mock.invocationCallOrder[0]);
    expect(
      mockStopCronJobs.mock.invocationCallOrder[0],
    ).toBeLessThan(mockCloseWorker.mock.invocationCallOrder[0]);

    // Repeated signals must not trigger duplicate cleanup.
    await onSigint();
    await flush();

    expect(mockServerClose).toHaveBeenCalledTimes(1);
    expect(mockStopCronJobs).toHaveBeenCalledTimes(1);
    expect(mockCloseWorker).toHaveBeenCalledTimes(1);
    expect(mockCloseQueue).toHaveBeenCalledTimes(1);
    expect(mockQuit).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });
});
