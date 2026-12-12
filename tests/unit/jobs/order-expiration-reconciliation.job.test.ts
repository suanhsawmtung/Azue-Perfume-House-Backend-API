const mockSchedule = jest.fn();
const mockQueryRaw = jest.fn();
const mockExpire = jest.fn();
const mockTasks: { start: jest.Mock }[] = [];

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
    const task = { start: jest.fn() };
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
});
