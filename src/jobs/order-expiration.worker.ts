import { Job, Worker } from "bullmq";
import Redis from "ioredis";
import { env } from "../config/env";
import { expireOrderIfNeeded } from "../services/order/order-expiration.service";
import {
  ORDER_EXPIRATION_QUEUE_NAME,
  type OrderExpirationJobData,
} from "./order-expiration.queue";

let connection: Redis | null = null;
let worker: Worker<OrderExpirationJobData> | null = null;
let startPromise: Promise<Worker<OrderExpirationJobData>> | null = null;

const getConnection = (): Redis => {
  if (!connection) {
    connection = new Redis(env.redisUrl, {
      maxRetriesPerRequest: null,
    });
    connection.on("error", (err) => {
      console.error(
        "❌ Order expiration worker Redis connection error:",
        err.message,
      );
    });
  }
  return connection;
};

/**
 * BullMQ processor for `expire-order` jobs. Validates the payload and
 * delegates all expiration decisions to the shared service, which re-reads
 * PostgreSQL state under the order lock. Throws on invalid payloads and
 * propagates service failures so BullMQ retries with backoff.
 */
export const expireOrderJobProcessor = async (
  job: Job<OrderExpirationJobData>,
): Promise<void> => {
  const orderId = job.data?.orderId;

  if (!Number.isInteger(orderId) || (orderId as number) <= 0) {
    throw new Error(
      `Invalid expire-order job payload: orderId must be a positive integer, received ${JSON.stringify(orderId)}.`,
    );
  }

  const result = await expireOrderIfNeeded(orderId);

  if (result.expired) {
    console.log(`Order ${orderId} expired: payment not submitted before deadline.`);
  } else {
    console.log(
      `Order ${orderId} expiration skipped (${result.reason}).`,
    );
  }
};

/**
 * Starts the order-expiration Worker and waits until it is actually ready
 * to consume jobs (BullMQ `waitUntilReady()`). Successful construction is
 * NOT treated as successful startup: asynchronous connection errors reject
 * the returned promise. On readiness failure any partially initialized
 * Worker/connection is torn down before the error propagates, so a later
 * call starts cleanly instead of reusing broken state.
 *
 * Idempotent: concurrent or repeated calls share one startup attempt and
 * one Worker instance (listeners are attached exactly once, at
 * construction). Uses a dedicated ioredis connection — never the shared
 * node-redis singleton.
 */
export const startOrderExpirationWorker =
  (): Promise<Worker<OrderExpirationJobData>> => {
    if (startPromise) {
      return startPromise;
    }

    startPromise = (async () => {
      try {
        worker = new Worker<OrderExpirationJobData>(
          ORDER_EXPIRATION_QUEUE_NAME,
          expireOrderJobProcessor,
          { connection: getConnection() },
        );

        // Worker-level runtime/connection errors (distinct from per-job
        // "failed" events). Attached before readiness so synchronous and
        // asynchronous startup errors are handled, never unhandled.
        worker.on("error", (err) => {
          console.error("❌ Order expiration worker error:", err.message);
        });

        worker.on("failed", (job, err) => {
          console.error(
            `Order expiration job failed for order ${job?.data?.orderId} (attempt ${job?.attemptsMade}):`,
            err.message,
          );
        });

        await worker.waitUntilReady();
        return worker;
      } catch (error) {
        // Tear down partial state so no zombie Worker/connection remains,
        // then propagate the startup failure to the caller.
        await closeOrderExpirationWorker();
        startPromise = null;
        throw error;
      }
    })();

    return startPromise;
  };

/**
 * Closes the Worker and disconnects its dedicated Redis connection.
 * Safe when never started and safe to call repeatedly. Does not touch the
 * queue or the shared node-redis singleton.
 */
export const closeOrderExpirationWorker = async (): Promise<void> => {
  startPromise = null;

  if (worker) {
    const activeWorker = worker;
    worker = null;
    try {
      await activeWorker.close();
    } catch (error) {
      console.error("Failed to close order expiration worker:", error);
    }
  }

  if (connection) {
    const activeConnection = connection;
    connection = null;
    try {
      activeConnection.disconnect();
    } catch (error) {
      console.error(
        "Failed to disconnect order expiration worker Redis connection:",
        error,
      );
    }
  }
};
