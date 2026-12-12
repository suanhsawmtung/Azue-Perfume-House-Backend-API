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

export interface OrderExpirationReconciliationSummary {
  candidates: number;
  expired: number;
  skipped: number;
  failed: number;
}

let isReconciliationRunning = false;

const findExpiredOrderCandidates = async (): Promise<number[]> => {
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
    LIMIT ${ORDER_EXPIRATION_RECONCILIATION_BATCH_SIZE}
  `;
  return rows.map((row) => row.id);
};

/**
 * Runs one reconciliation pass. Returns null when a previous run is still
 * in progress in this process (overlap prevention) or when candidate
 * selection itself fails; both are logged. Individual order failures are
 * counted and logged without aborting the remaining candidates. Never
 * throws, so the schedule always survives to the next hour.
 */
export const runOrderExpirationReconciliation =
  async (): Promise<OrderExpirationReconciliationSummary | null> => {
    if (isReconciliationRunning) {
      console.log(
        "⏭️ Order expiration reconciliation already in progress; skipping this run.",
      );
      return null;
    }

    isReconciliationRunning = true;
    try {
      let candidateIds: number[];
      try {
        candidateIds = await findExpiredOrderCandidates();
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
          if (result.expired) {
            summary.expired += 1;
          } else {
            summary.skipped += 1;
          }
        } catch (error) {
          summary.failed += 1;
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
