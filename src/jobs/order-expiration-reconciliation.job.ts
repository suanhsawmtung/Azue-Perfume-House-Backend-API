import cron from "node-cron";
import { OrderSource, OrderStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { expireOrderIfNeeded } from "../services/order/order-expiration.service";

/**
 * Hourly Cron reconciliation safety net for order expiration.
 *
 * BullMQ delayed jobs are the primary expiration mechanism; this job only
 * recovers orders whose job was lost, delayed indefinitely, or never
 * processed. PostgreSQL is the source of truth: candidates are selected
 * with a single bounded query using database wall-clock time
 * (clock_timestamp()), and every candidate is decided by the shared
 * expireOrderIfNeeded service, which re-checks all conditions under the
 * order lock. This job contains no expiration business logic, releases
 * no reservations directly, and enqueues no BullMQ jobs.
 */
export const ORDER_EXPIRATION_RECONCILIATION_CRON = "0 * * * *";

/** Max candidates processed per run; the hourly cadence drains backlogs. */
export const ORDER_EXPIRATION_RECONCILIATION_BATCH_SIZE = 100;

/**
 * Passes a repeatedly failing candidate stays out of selection after a
 * failure. With the hourly schedule this spaces retries ~8 hours apart:
 * a persistently failing oldest candidate can no longer occupy a batch
 * slot every pass and starve later eligible orders, while still being
 * retried regularly (and succeeding whenever the failure clears). The
 * persisted deadline remains the only eligibility truth — cooled-down
 * orders are never marked expired or dropped permanently.
 */
export const ORDER_EXPIRATION_RECONCILIATION_FAILURE_COOLDOWN_PASSES = 8;

export interface OrderExpirationReconciliationSummary {
  candidates: number;
  expired: number;
  skipped: number;
  failed: number;
}

let isReconciliationRunning = false;
let currentRunPromise: Promise<OrderExpirationReconciliationSummary | null> | null =
  null;
/** Set by stopOrderExpirationReconciliation(); blocks new passes. */
let reconciliationStopped = false;
/** Monotonic pass counter (health of a pass vs. calendar time). */
let reconciliationPass = 0;
/** orderId → first pass at which it may be selected again after a
 *  processing failure. Entries are pruned once that pass is reached,
 *  so the map stays bounded by failures within the cooldown window. */
const failedCandidateRetryAfterPass = new Map<number, number>();

/**
 * Start/stop transitions are serialized through this chain in request
 * order. A start requested while a stop is queued or running is applied
 * only after that stop (including waiting for its in-flight pass) has
 * completely finished — it can never reactivate the schedule early or
 * let a new pass slip in while shutdown is still waiting. Transition
 * tasks never await other transitions (a stop task awaits only the
 * in-flight pass, which enqueues nothing), so the chain cannot deadlock.
 */
let lifecycleChain: Promise<void> = Promise.resolve();
/** Transitions requested but not yet finished (queued or running). */
let transitionsPending = 0;
/** Monotonic sequence stamped on every start/stop request at call time.
 *  A queued start may reopen the gate only if it is still the latest
 *  requested transition when its task executes; if a later stop (or any
 *  later transition) superseded it, the start is dropped and the gate
 *  stays closed. */
let transitionSequence = 0;

const enqueueTransition = (task: () => Promise<void>): Promise<void> => {
  transitionsPending += 1;
  const result = lifecycleChain.then(task, task);
  lifecycleChain = result.then(
    () => {
      transitionsPending -= 1;
    },
    () => {
      transitionsPending -= 1;
    },
  );
  return result;
};

const findExpiredOrderCandidates = async (limit: number): Promise<number[]> => {
  const rows = await prisma.$queryRaw<{ id: number }[]>`
    SELECT "id"
    FROM "Order" AS "o"
    WHERE "o"."deletedAt" IS NULL
      AND "o"."source" = ${OrderSource.CUSTOMER}
      AND "o"."status" IN (${OrderStatus.PENDING}, ${OrderStatus.ACCEPTED})
      AND "o"."paymentSubmissionDeadline" IS NOT NULL
      AND "o"."paymentSubmissionDeadline" < clock_timestamp()
      AND NOT EXISTS (
        SELECT 1
        FROM "Payment" AS "p"
        WHERE "p"."orderId" = "o"."id"
          AND "p"."deletedAt" IS NULL
      )
    ORDER BY "o"."paymentSubmissionDeadline" ASC
    LIMIT ${limit}
  `;
  return rows.map((row) => row.id);
};

/**
 * One reconciliation pass. Guards (stopped / already running) are checked
 * synchronously by the public wrapper before this starts; the same
 * checks are repeated here so the pass itself is safe if reached any
 * other way. Returns null when skipped or when candidate selection
 * fails; both are logged. Individual order failures are counted and
 * logged without aborting the remaining candidates. Never throws, so
 * the schedule always survives to the next hour.
 */
const executeReconciliationPass =
  async (): Promise<OrderExpirationReconciliationSummary | null> => {
    if (reconciliationStopped) {
      console.log(
        "⏭️ Order expiration reconciliation is stopped; skipping this run.",
      );
      return null;
    }

    if (isReconciliationRunning) {
      console.log(
        "⏭️ Order expiration reconciliation already in progress; skipping this run.",
      );
      return null;
    }

    isReconciliationRunning = true;
    reconciliationPass += 1;
    const currentPass = reconciliationPass;
    try {
      let candidateIds: number[];
      try {
        // Prune cooled-down failures whose retry pass has been reached,
        // then fetch enough oldest rows to fill the batch after those
        // still cooling down are filtered out in memory. The deadline
        // ordering and clock_timestamp() boundary stay in SQL; only the
        // (bounded, in-process) failure cooldown is applied here.
        for (const [failedOrderId, retryAfterPass] of [
          ...failedCandidateRetryAfterPass.entries(),
        ]) {
          if (currentPass >= retryAfterPass) {
            failedCandidateRetryAfterPass.delete(failedOrderId);
          }
        }
        const oldestCandidateIds = await findExpiredOrderCandidates(
          ORDER_EXPIRATION_RECONCILIATION_BATCH_SIZE +
            failedCandidateRetryAfterPass.size,
        );
        candidateIds = oldestCandidateIds
          .filter((id) => !failedCandidateRetryAfterPass.has(id))
          .slice(0, ORDER_EXPIRATION_RECONCILIATION_BATCH_SIZE);
      } catch (error) {
        console.error(
          "❌ Order expiration reconciliation candidate query failed:",
          error instanceof Error ? error.message : error,
        );
        return null;
      }

      const summary: OrderExpirationReconciliationSummary = {
        candidates: candidateIds.length,
        expired: 0,
        skipped: 0,
        failed: 0,
      };

      // Sequential on purpose: each expiration is its own short
      // transaction under the order lock; a bounded, ordered pass keeps
      // lock contention predictable. The service re-checks everything,
      // so candidates that became ineligible since selection skip safely.
      for (const orderId of candidateIds) {
        try {
          const result = await expireOrderIfNeeded(orderId);
          // Processed (expired or safely skipped): any earlier failure
          // cooldown for this order no longer applies.
          failedCandidateRetryAfterPass.delete(orderId);
          if (result.expired) {
            summary.expired += 1;
          } else {
            summary.skipped += 1;
          }
        } catch (error) {
          summary.failed += 1;
          // Cool this candidate down for the next
          // ORDER_EXPIRATION_RECONCILIATION_FAILURE_COOLDOWN_PASSES
          // passes so it cannot permanently occupy a batch slot; it
          // stays fully eligible afterwards and is retried then.
          failedCandidateRetryAfterPass.set(
            orderId,
            currentPass +
              ORDER_EXPIRATION_RECONCILIATION_FAILURE_COOLDOWN_PASSES +
              1,
          );
          console.error(
            `❌ Order expiration reconciliation failed for order ${orderId}:`,
            error instanceof Error ? error.message : error,
          );
        }
      }

      console.log(
        `Order expiration reconciliation complete: ${summary.candidates} candidate(s) found, ` +
          `${summary.expired} expired, ${summary.skipped} skipped, ${summary.failed} failed.`,
      );
      return summary;
    } finally {
      isReconciliationRunning = false;
    }
  };

export const runOrderExpirationReconciliation =
  (): Promise<OrderExpirationReconciliationSummary | null> => {
    // Synchronous guards: overlapping or post-shutdown calls return null
    // immediately and never replace the tracked in-flight run promise
    // that stopOrderExpirationReconciliation() waits on.
    if (reconciliationStopped) {
      console.log(
        "⏭️ Order expiration reconciliation is stopped; skipping this run.",
      );
      return Promise.resolve(null);
    }
    if (isReconciliationRunning) {
      console.log(
        "⏭️ Order expiration reconciliation already in progress; skipping this run.",
      );
      return Promise.resolve(null);
    }

    const runPromise = executeReconciliationPass();
    currentRunPromise = runPromise;
    void runPromise.then(
      () => {
        if (currentRunPromise === runPromise) {
          currentRunPromise = null;
        }
      },
      () => {
        if (currentRunPromise === runPromise) {
          currentRunPromise = null;
        }
      },
    );
    return runPromise;
  };

/**
 * Activates the hourly schedule. Registration (cron.schedule at module
 * load) is separate from activation: nothing ticks until this is called,
 * which the server entrypoint does only after shared Redis and the
 * expiration Worker are ready.
 *
 * Deterministic concurrent-start semantics: when no lifecycle transition
 * is pending, activation applies immediately. When a stop is queued or
 * running, the restart is queued behind it and applied only after the
 * stop has completely finished (including its wait for the in-flight
 * pass) — the returned promise resolves at that point. Transitions
 * always apply in request order, so a stop requested after a start wins:
 * a queued start superseded by any later-requested transition is dropped
 * instead of reopening the gate, and can never let a pass begin before
 * that later stop's task executes.
 */
export const startOrderExpirationReconciliation = (): Promise<void> => {
  const requestSequence = (transitionSequence += 1);

  if (transitionsPending === 0) {
    reconciliationStopped = false;
    orderExpirationReconciliationJob.start();
    return Promise.resolve();
  }

  return enqueueTransition(async () => {
    if (requestSequence !== transitionSequence) {
      // Superseded by a later-requested transition (e.g. a stop issued
      // after this start): do not reopen the gate or restart the task.
      return;
    }
    reconciliationStopped = false;
    orderExpirationReconciliationJob.start();
  });
};

/**
 * Prevents new passes and stops the schedule, then waits for any
 * in-progress pass to finish so callers can close shared dependencies
 * safely. Repeat-safe.
 *
 * The stopped gate is set synchronously at call time — before the queued
 * teardown task executes — so no new pass can start from this moment on,
 * including via a start() requested during the stop (that restart is
 * queued behind this stop, see startOrderExpirationReconciliation). The
 * teardown task re-asserts the gate, stops the schedule, and waits for
 * the pass that was in flight; passes cannot have started after the
 * synchronous gate, so that pass is the only one it must wait for.
 */
export const stopOrderExpirationReconciliation = (): Promise<void> => {
  transitionSequence += 1;
  reconciliationStopped = true;

  return enqueueTransition(async () => {
    reconciliationStopped = true;
    orderExpirationReconciliationJob.stop();

    const inFlightRun = currentRunPromise;
    if (inFlightRun) {
      await inFlightRun.catch(() => undefined);
    }
  });
};

export const orderExpirationReconciliationJob = cron.schedule(
  ORDER_EXPIRATION_RECONCILIATION_CRON,
  async () => {
    try {
      await runOrderExpirationReconciliation();
    } catch (error) {
      // runOrderExpirationReconciliation never throws by design; this
      // guard ensures the Cron callback can never reject and silently
      // stop future scheduled runs.
      console.error(
        "❌ Order expiration reconciliation job failed:",
        error instanceof Error ? error.message : error,
      );
    }
  },
);
