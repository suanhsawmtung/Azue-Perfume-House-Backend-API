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
/** Incremented per startup attempt; lets shutdown avoid clearing the
 *  cached promise of a newer attempt requested after it. */
let attemptSequence = 0;
/** Attempt sequence of the cached `startPromise`. */
let startPromiseSequence = 0;
/** Shutdowns requested but not yet finished (incremented synchronously
 *  at close() call time, before the queued teardown executes). */
let shutdownsPending = 0;
/** Attempt sequence targeted by the most recent shutdown request. A
 *  cached startup at or below this sequence is stale: its Worker is
 *  about to be torn down, so new starts must queue a fresh attempt
 *  behind the teardown instead of returning the cached promise. */
let lastShutdownRequestSequence = -1;

/**
 * Serializes every startup/teardown step through one promise chain.
 * A new startup attempt therefore cannot begin until a previous failed
 * attempt's cleanup has completely finished, and no task ever awaits a
 * task enqueued behind itself (teardown inside a failed attempt runs
 * directly on captured instances, never through this queue).
 */
let lifecycleChain: Promise<void> = Promise.resolve();

const enqueueLifecycle = <T>(task: () => Promise<T>): Promise<T> => {
  const result = lifecycleChain.then(task, task);
  lifecycleChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
};

/** Closes exactly the given instances — never whatever is current later. */
const teardownWorker = async (
  workerToClose: Worker<OrderExpirationJobData> | null,
  connectionToClose: Redis | null,
): Promise<void> => {
  if (workerToClose) {
    try {
      await workerToClose.close();
    } catch (error) {
      console.error("Failed to close order expiration worker:", error);
    }
  }

  if (connectionToClose) {
    try {
      connectionToClose.disconnect();
    } catch (error) {
      console.error(
        "Failed to disconnect order expiration worker Redis connection:",
        error,
      );
    }
  }
};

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
 * the returned promise. On readiness failure the attempt tears down its
 * own Worker/connection before the promise rejects, and the cached
 * promise is cleared only after that teardown has fully settled — so a
 * concurrent caller joins the failed attempt instead of racing its
 * cleanup, and a later call retries from a clean state.
 *
 * Idempotent: concurrent or repeated calls share one startup attempt and
 * one Worker instance (listeners are attached exactly once, at
 * construction) — unless a shutdown is queued/running, in which case the
 * cached promise is stale: the request queues a fresh attempt behind the
 * teardown instead of returning a Worker that is about to close.
 * Startup and shutdown are serialized through a single
 * lifecycle chain, so teardown can never touch resources belonging to a
 * newer Worker. Uses a dedicated ioredis connection — never the shared
 * node-redis singleton.
 */
export const startOrderExpirationWorker =
  (): Promise<Worker<OrderExpirationJobData>> => {
    if (startPromise) {
      const cachedIsStale =
        shutdownsPending > 0 &&
        startPromiseSequence <= lastShutdownRequestSequence;
      if (!cachedIsStale) {
        return startPromise;
      }
      // A shutdown is queued/running that will tear down the cached
      // attempt's Worker. Fall through: the fresh attempt below is
      // enqueued behind that teardown and initializes a new Worker.
      // (A second start during the same window returns this fresh
      // attempt from the cache — its sequence is past the watermark.)
    }

    attemptSequence += 1;
    startPromiseSequence = attemptSequence;

    const attempt = enqueueLifecycle(async () => {
      let attemptConnection: Redis | null = null;
      let attemptWorker: Worker<OrderExpirationJobData> | null = null;

      try {
        attemptConnection = getConnection();
        attemptWorker = new Worker<OrderExpirationJobData>(
          ORDER_EXPIRATION_QUEUE_NAME,
          expireOrderJobProcessor,
          { connection: attemptConnection },
        );
        worker = attemptWorker;

        // Worker-level runtime/connection errors (distinct from per-job
        // "failed" events). Attached before readiness so synchronous and
        // asynchronous startup errors are handled, never unhandled.
        attemptWorker.on("error", (err) => {
          console.error("❌ Order expiration worker error:", err.message);
        });

        attemptWorker.on("failed", (job, err) => {
          console.error(
            `Order expiration job failed for order ${job?.data?.orderId} (attempt ${job?.attemptsMade}):`,
            err.message,
          );
        });

        await attemptWorker.waitUntilReady();
        return attemptWorker;
      } catch (error) {
        // Tear down only this attempt's own instances (identity-safe:
        // serialized lifecycle guarantees globals still refer to them),
        // then propagate the startup failure to the caller.
        if (worker === attemptWorker) {
          worker = null;
        }
        if (connection === attemptConnection) {
          connection = null;
        }
        await teardownWorker(attemptWorker, attemptConnection);
        throw error;
      }
    });

    startPromise = attempt;

    // On success the resolved promise stays cached so repeat calls return
    // the same Worker. On failure it is cleared only now — i.e. after the
    // attempt's in-chain teardown above has completely finished — and
    // only if no newer attempt has replaced it.
    void attempt.then(
      () => undefined,
      () => {
        if (startPromise === attempt) {
          startPromise = null;
        }
      },
    );

    return attempt;
  };

/**
 * Closes the Worker and disconnects its dedicated Redis connection.
 * Safe when never started and safe to call repeatedly. Serialized with
 * startup through the lifecycle chain: waits for any in-flight attempt
 * to settle, then tears down exactly the instances current at execution
 * time. Does not touch the queue or the shared node-redis singleton.
 */
export const closeOrderExpirationWorker = async (): Promise<void> => {
  const sequenceAtRequest = attemptSequence;
  // Recorded synchronously at call time (before any await) so a start
  // requested while this shutdown is merely queued — not yet executing —
  // can tell the cached startup promise is stale and queue behind us.
  shutdownsPending += 1;
  lastShutdownRequestSequence = sequenceAtRequest;

  try {
    await enqueueLifecycle(async () => {
      const workerToClose = worker;
      worker = null;
      const connectionToClose = connection;
      connection = null;

      // Clear the cached startup promise only if no newer attempt was
      // requested after this shutdown: a queued newer attempt owns it.
      if (attemptSequence === sequenceAtRequest) {
        startPromise = null;
      }

      await teardownWorker(workerToClose, connectionToClose);
    });
  } finally {
    shutdownsPending -= 1;
  }
};
