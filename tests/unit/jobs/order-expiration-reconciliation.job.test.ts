const mockSchedule = jest.fn();
const mockQueryRaw = jest.fn();
const mockExpire = jest.fn();
const mockTasks: { start: jest.Mock; stop: jest.Mock }[] = [];

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: mockSchedule },
}));

jest.mock("../../../src/lib/prisma", () => ({
  prisma: { $queryRaw: mockQueryRaw },
}));

jest.mock("../../../src/services/order/order-expiration.service", () => ({
  expireOrderIfNeeded: mockExpire,
}));

// Only used by the app-import boundary test: keep the real Express app
// assemblable without pulling in the full route/passport/swagger tree.
jest.mock("../../../src/routes", () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock("../../../src/config/passport", () => ({
  __esModule: true,
  default: {
    initialize: () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  },
}));

jest.mock("../../../src/docs/swagger", () => ({
  swaggerSpec: {},
}));

let logSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;

const flush = async (times = 5) => {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const loadJob = () => {
  jest.resetModules();
  return require("../../../src/jobs/order-expiration-reconciliation.job");
};

beforeEach(() => {
  jest.clearAllMocks();
  mockTasks.length = 0;

  mockSchedule.mockImplementation(() => {
    const task = { start: jest.fn(), stop: jest.fn() };
    mockTasks.push(task);
    return task;
  });
  mockQueryRaw.mockResolvedValue([]);
  mockExpire.mockResolvedValue({ expired: true, orderId: 0 });

  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

describe("order expiration reconciliation cron registration", () => {
  it("schedules hourly at minute 0 following existing cron conventions", () => {
    const job = loadJob();

    expect(mockSchedule).toHaveBeenCalledTimes(1);
    expect(mockSchedule.mock.calls[0][0]).toBe("0 * * * *");
    expect(typeof mockSchedule.mock.calls[0][1]).toBe("function");
    expect(job.ORDER_EXPIRATION_RECONCILIATION_CRON).toBe("0 * * * *");
    expect(job.orderExpirationReconciliationJob).toBe(mockTasks[0]);
    // Registration only: importing must not activate the schedule.
    expect(mockTasks[0].start).not.toHaveBeenCalled();
  });

  it("importing the Express app does not register or start cron jobs", () => {
    jest.resetModules();

    require("../../../src/app");

    expect(mockSchedule).not.toHaveBeenCalled();
    expect(mockTasks).toHaveLength(0);
  });

  it("is started by startCronJobs alongside the existing jobs", () => {
    jest.resetModules();
    const { startCronJobs } = require("../../../src/jobs");

    startCronJobs();

    expect(mockSchedule.mock.calls.map((call: any[]) => call[0])).toEqual(
      expect.arrayContaining(["0 5 * * *", "0 * * * *", "15 5 * * *"]),
    );
    expect(mockTasks).toHaveLength(3);
    mockTasks.forEach((task) => {
      expect(task.start).toHaveBeenCalledTimes(1);
    });
  });

  it("stopCronJobs stops every cron task and is repeat-safe", async () => {
    jest.resetModules();
    const { startCronJobs, stopCronJobs } = require("../../../src/jobs");

    startCronJobs();
    await stopCronJobs();
    await expect(stopCronJobs()).resolves.toBeUndefined();

    expect(mockTasks).toHaveLength(3);
    mockTasks.forEach((task) => {
      expect(task.stop).toHaveBeenCalled();
    });
  });
});

describe("order expiration reconciliation start/stop lifecycle", () => {
  it("stop waits for an in-progress pass, prevents new passes, and restart re-enables", async () => {
    const job = loadJob();
    job.startOrderExpirationReconciliation();
    expect(mockTasks[0].start).toHaveBeenCalledTimes(1);

    mockQueryRaw.mockResolvedValue([{ id: 51 }]);
    let releaseExpire: (value: any) => void = () => undefined;
    mockExpire.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseExpire = resolve;
        }),
    );

    const runPromise = job.runOrderExpirationReconciliation();
    await flush();
    expect(mockExpire).toHaveBeenCalledTimes(1);

    let stopSettled = false;
    const stopping = job.stopOrderExpirationReconciliation().then(() => {
      stopSettled = true;
    });
    await flush();
    expect(mockTasks[0].stop).toHaveBeenCalledTimes(1);
    // Shutdown has not completed while the pass is still in flight.
    expect(stopSettled).toBe(false);

    // New passes are prevented immediately, even before the
    // in-flight pass finishes.
    await expect(job.runOrderExpirationReconciliation()).resolves.toBeNull();

    releaseExpire({ expired: true, orderId: 51 });
    await expect(runPromise).resolves.toEqual({
      candidates: 1,
      expired: 1,
      skipped: 0,
      failed: 0,
    });
    await stopping;
    expect(stopSettled).toBe(true);

    // After stop: scheduled callback and direct runs are both inert.
    const queriesBefore = mockQueryRaw.mock.calls.length;
    const cronCallback = mockSchedule.mock.calls[0][1];
    await cronCallback();
    await expect(job.runOrderExpirationReconciliation()).resolves.toBeNull();
    expect(mockQueryRaw.mock.calls.length).toBe(queriesBefore);

    // Repeated shutdown is safe.
    await expect(
      job.stopOrderExpirationReconciliation(),
    ).resolves.toBeUndefined();
    await expect(
      job.stopOrderExpirationReconciliation(),
    ).resolves.toBeUndefined();

    // Restart re-enables passes.
    job.startOrderExpirationReconciliation();
    expect(mockTasks[0].start).toHaveBeenCalledTimes(2);
    mockQueryRaw.mockResolvedValue([]);
    await expect(job.runOrderExpirationReconciliation()).resolves.toEqual({
      candidates: 0,
      expired: 0,
      skipped: 0,
      failed: 0,
    });
  });

  it("start requested during an in-progress stop is queued until the stop fully completes", async () => {
    const job = loadJob();
    job.startOrderExpirationReconciliation();
    expect(mockTasks[0].start).toHaveBeenCalledTimes(1);

    mockQueryRaw.mockResolvedValue([{ id: 61 }]);
    let releaseExpire: (value: any) => void = () => undefined;
    mockExpire.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseExpire = resolve;
        }),
    );

    const runPromise = job.runOrderExpirationReconciliation();
    await flush();
    expect(mockExpire).toHaveBeenCalledTimes(1);
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);

    // Stop: gate closes synchronously, teardown waits for the pass.
    let stopSettled = false;
    const stopping = job.stopOrderExpirationReconciliation().then(() => {
      stopSettled = true;
    });

    // Start during the pending stop: queued, must not reactivate yet.
    let restartSettled = false;
    const restarting = job
      .startOrderExpirationReconciliation()
      .then(() => {
        restartSettled = true;
      });

    await flush();
    expect(stopSettled).toBe(false);
    expect(restartSettled).toBe(false);
    expect(mockTasks[0].start).toHaveBeenCalledTimes(1);

    // A scheduled callback firing during the overlap begins no new pass.
    const cronCallback = mockSchedule.mock.calls[0][1];
    await cronCallback();
    await expect(job.runOrderExpirationReconciliation()).resolves.toBeNull();
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    expect(mockExpire).toHaveBeenCalledTimes(1);
    expect(stopSettled).toBe(false);

    // Release the original pass: stop completes only now, and no pass
    // is active or starts by itself at that point.
    releaseExpire({ expired: true, orderId: 61 });
    await expect(runPromise).resolves.toEqual({
      candidates: 1,
      expired: 1,
      skipped: 0,
      failed: 0,
    });
    await stopping;
    expect(stopSettled).toBe(true);
    expect(mockExpire).toHaveBeenCalledTimes(1);

    // Queued restart semantics: applied after the stop completed.
    await restarting;
    expect(restartSettled).toBe(true);
    expect(mockTasks[0].start).toHaveBeenCalledTimes(2);

    // After the restart, scheduled callbacks run passes again.
    mockQueryRaw.mockResolvedValue([{ id: 62 }]);
    mockExpire.mockResolvedValue({ expired: true, orderId: 62 });
    await cronCallback();
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
    expect(mockExpire).toHaveBeenCalledWith(62);
  });

  it("a queued start superseded by a later stop never reopens the gate", async () => {
    const job = loadJob();
    job.startOrderExpirationReconciliation();
    expect(mockTasks[0].start).toHaveBeenCalledTimes(1);

    mockQueryRaw.mockResolvedValue([{ id: 71 }]);
    let releaseExpire: (value: any) => void = () => undefined;
    mockExpire.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseExpire = resolve;
        }),
    );

    const runPromise = job.runOrderExpirationReconciliation();
    await flush();
    expect(mockExpire).toHaveBeenCalledTimes(1);
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);

    // Stop A: pending, waiting for the in-flight pass.
    let stopASettled = false;
    const stopA = job.stopOrderExpirationReconciliation().then(() => {
      stopASettled = true;
    });

    // Start B: queued behind stop A.
    let startCountAtRestartResolution = -1;
    let restartSettled = false;
    const restartB = job
      .startOrderExpirationReconciliation()
      .then(() => {
        restartSettled = true;
        startCountAtRestartResolution = mockTasks[0].start.mock.calls.length;
      });

    // Stop C: requested after start B, so B is superseded.
    let stopCSettled = false;
    const stopC = job.stopOrderExpirationReconciliation().then(() => {
      stopCSettled = true;
    });

    await flush();
    expect(stopASettled).toBe(false);
    expect(restartSettled).toBe(false);
    expect(stopCSettled).toBe(false);
    expect(mockTasks[0].start).toHaveBeenCalledTimes(1);
    expect(mockTasks[0].stop).toHaveBeenCalledTimes(1);

    // Gate closed throughout the overlap: callback and direct runs inert.
    const cronCallback = mockSchedule.mock.calls[0][1];
    await cronCallback();
    await expect(job.runOrderExpirationReconciliation()).resolves.toBeNull();
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    expect(mockExpire).toHaveBeenCalledTimes(1);

    // Release the original pass. A completes, B executes but is
    // superseded by C, then C completes with no active pass.
    releaseExpire({ expired: true, orderId: 71 });
    await expect(runPromise).resolves.toEqual({
      candidates: 1,
      expired: 1,
      skipped: 0,
      failed: 0,
    });
    await stopA;
    await restartB;
    await stopC;
    await flush();

    expect(restartSettled).toBe(true);
    // B never reactivated the schedule when its queued task executed.
    expect(startCountAtRestartResolution).toBe(1);
    expect(mockTasks[0].start).toHaveBeenCalledTimes(1);
    expect(mockTasks[0].stop).toHaveBeenCalledTimes(2);
    expect(stopCSettled).toBe(true);

    // Final state is stopped: no callback/direct invocation starts a pass.
    await cronCallback();
    await expect(job.runOrderExpirationReconciliation()).resolves.toBeNull();
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    expect(mockExpire).toHaveBeenCalledTimes(1);

    // A fresh start requested after stop C completed reactivates.
    await job.startOrderExpirationReconciliation();
    expect(mockTasks[0].start).toHaveBeenCalledTimes(2);
    mockQueryRaw.mockResolvedValue([{ id: 72 }]);
    mockExpire.mockResolvedValue({ expired: true, orderId: 72 });
    await cronCallback();
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
    expect(mockExpire).toHaveBeenCalledWith(72);
  });

  it("stop before any start is safe and blocks direct runs", async () => {
    const job = loadJob();

    await expect(
      job.stopOrderExpirationReconciliation(),
    ).resolves.toBeUndefined();
    await expect(job.runOrderExpirationReconciliation()).resolves.toBeNull();
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });
});

describe("order expiration reconciliation run", () => {
  it("selects candidates with DB-time, customer/status/deadline/payment filters and a bounded limit", async () => {
    const job = loadJob();
    mockQueryRaw.mockResolvedValue([{ id: 11 }]);

    await job.runOrderExpirationReconciliation();

    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    const call = mockQueryRaw.mock.calls[0];
    const sql = Array.from(call[0] as TemplateStringsArray).join(" ");
    const params = call.slice(1);

    expect(sql).toContain("clock_timestamp()");
    expect(sql).toContain('"deletedAt" IS NULL');
    expect(sql).toContain('"paymentSubmissionDeadline" IS NOT NULL');
    expect(sql).toContain("NOT EXISTS");
    expect(sql).toContain('"Payment"');
    expect(sql).toContain("ORDER BY");
    expect(sql).toContain("LIMIT");

    expect(params).toContain("CUSTOMER");
    expect(params).toContain("PENDING");
    expect(params).toContain("ACCEPTED");
    expect(params).toContain(job.ORDER_EXPIRATION_RECONCILIATION_BATCH_SIZE);
    expect(job.ORDER_EXPIRATION_RECONCILIATION_BATCH_SIZE).toBe(100);
  });

  it("calls the expiration service once per candidate and summarizes outcomes", async () => {
    const job = loadJob();
    mockQueryRaw.mockResolvedValue([{ id: 11 }, { id: 12 }, { id: 13 }]);
    mockExpire
      .mockResolvedValueOnce({ expired: true, orderId: 11 })
      .mockResolvedValueOnce({
        expired: false,
        orderId: 12,
        reason: "PAYMENT_ALREADY_SUBMITTED",
      })
      .mockResolvedValueOnce({
        expired: false,
        orderId: 13,
        reason: "STATUS_NOT_ELIGIBLE",
      });

    const summary = await job.runOrderExpirationReconciliation();

    expect(mockExpire.mock.calls.map((call: any[]) => call[0])).toEqual([
      11, 12, 13,
    ]);
    expect(summary).toEqual({
      candidates: 3,
      expired: 1,
      skipped: 2,
      failed: 0,
    });
  });

  it("one candidate failure does not prevent processing the remaining candidates", async () => {
    const job = loadJob();
    mockQueryRaw.mockResolvedValue([{ id: 21 }, { id: 22 }, { id: 23 }]);
    mockExpire
      .mockResolvedValueOnce({ expired: true, orderId: 21 })
      .mockRejectedValueOnce(new Error("database deadlock"))
      .mockResolvedValueOnce({ expired: true, orderId: 23 });

    const summary = await job.runOrderExpirationReconciliation();

    expect(mockExpire).toHaveBeenCalledTimes(3);
    expect(summary).toEqual({
      candidates: 3,
      expired: 2,
      skipped: 0,
      failed: 1,
    });
  });

  it("returns an all-zero summary when there are no candidates", async () => {
    const job = loadJob();
    mockQueryRaw.mockResolvedValue([]);

    const summary = await job.runOrderExpirationReconciliation();

    expect(summary).toEqual({
      candidates: 0,
      expired: 0,
      skipped: 0,
      failed: 0,
    });
    expect(mockExpire).not.toHaveBeenCalled();
  });

  it("prevents overlapping runs while a previous run is in progress", async () => {
    const job = loadJob();
    mockQueryRaw.mockResolvedValue([{ id: 31 }]);

    let resolveExpire: (value: any) => void = () => undefined;
    mockExpire.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExpire = resolve;
        }),
    );

    const firstRun = job.runOrderExpirationReconciliation();
    await flush();
    expect(mockExpire).toHaveBeenCalledTimes(1);

    const overlappingResult = await job.runOrderExpirationReconciliation();
    expect(overlappingResult).toBeNull();
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);

    resolveExpire({ expired: true, orderId: 31 });
    await expect(firstRun).resolves.toEqual({
      candidates: 1,
      expired: 1,
      skipped: 0,
      failed: 0,
    });

    // After completion a later run proceeds normally.
    mockQueryRaw.mockResolvedValue([]);
    await expect(job.runOrderExpirationReconciliation()).resolves.toEqual({
      candidates: 0,
      expired: 0,
      skipped: 0,
      failed: 0,
    });
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
  });

  it("candidate query failure resolves safely and later runs still execute", async () => {
    loadJob();
    const cronCallback = mockSchedule.mock.calls[0][1];
    mockQueryRaw.mockRejectedValueOnce(new Error("connection terminated"));

    await expect(cronCallback()).resolves.toBeUndefined();
    expect(mockExpire).not.toHaveBeenCalled();

    mockQueryRaw.mockResolvedValue([{ id: 41 }]);
    mockExpire.mockResolvedValue({ expired: true, orderId: 41 });
    await cronCallback();

    expect(mockExpire).toHaveBeenCalledWith(41);
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
  });

  it("repeated failures among the oldest candidates do not starve later candidates, and recover after cooldown", async () => {
    const job = loadJob();

    // 250 eligible orders, oldest first. The oldest 100 (1..100) fail
    // persistently until `recovered` flips; successful processing
    // removes an order from eligibility, as the real service would
    // through its status/deadline re-checks under lock (this also
    // covers a BullMQ worker expiring the same order first: it simply
    // leaves the candidate set or skips safely in the service).
    let eligibleIds = Array.from({ length: 250 }, (_, i) => i + 1);
    let recovered = false;

    mockQueryRaw.mockImplementation(async (...args: any[]) => {
      const limit = args[args.length - 1] as number;
      return eligibleIds.slice(0, limit).map((id) => ({ id }));
    });
    mockExpire.mockImplementation(async (orderId: number) => {
      if (orderId <= 100 && !recovered) {
        throw new Error("persistent processing failure");
      }
      eligibleIds = eligibleIds.filter((id) => id !== orderId);
      return { expired: true, orderId };
    });

    const cooldown = job.ORDER_EXPIRATION_RECONCILIATION_FAILURE_COOLDOWN_PASSES;
    expect(cooldown).toBeGreaterThan(0);

    // Pass 1: the oldest 100 are attempted and all fail.
    await expect(job.runOrderExpirationReconciliation()).resolves.toEqual({
      candidates: 100,
      expired: 0,
      skipped: 0,
      failed: 100,
    });
    expect(mockExpire).toHaveBeenCalledTimes(100);

    // Pass 2: failing candidates are cooled down, so later eligible
    // orders (101..200) are processed instead of starving.
    await expect(job.runOrderExpirationReconciliation()).resolves.toEqual({
      candidates: 100,
      expired: 100,
      skipped: 0,
      failed: 0,
    });
    expect(mockExpire).toHaveBeenCalledTimes(200);
    expect(mockExpire.mock.calls[100][0]).toBe(101);

    // Pass 3: the remaining later candidates (201..250) are processed.
    await expect(job.runOrderExpirationReconciliation()).resolves.toEqual({
      candidates: 50,
      expired: 50,
      skipped: 0,
      failed: 0,
    });
    expect(mockExpire).toHaveBeenCalledTimes(250);

    // During the cooldown window only the failing candidates remain
    // eligible and none are retried yet.
    for (let pass = 4; pass <= cooldown + 1; pass += 1) {
      await expect(job.runOrderExpirationReconciliation()).resolves.toEqual({
        candidates: 0,
        expired: 0,
        skipped: 0,
        failed: 0,
      });
    }
    expect(mockExpire).toHaveBeenCalledTimes(250);
    expect(eligibleIds).toHaveLength(100);

    // Once the cooldown expires the previously failing candidates are
    // retried; with the failure cleared they are finally processed.
    recovered = true;
    await expect(job.runOrderExpirationReconciliation()).resolves.toEqual({
      candidates: 100,
      expired: 100,
      skipped: 0,
      failed: 0,
    });
    expect(mockExpire).toHaveBeenCalledTimes(350);
    expect(eligibleIds).toHaveLength(0);
  });
});
