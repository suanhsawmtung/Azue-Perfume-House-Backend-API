import { Queue } from "bullmq";
import Redis from "ioredis";
import { env } from "../config/env";

export const ORDER_EXPIRATION_QUEUE_NAME = "order-expiration";
export const ORDER_EXPIRATION_JOB_NAME = "expire-order";

export interface OrderExpirationJobData {
  orderId: number;
}

export const orderExpirationJobId = (orderId: number): string =>
  `${ORDER_EXPIRATION_JOB_NAME}-${orderId}`;

export const calculateExpirationDelay = (
  deadline: Date,
  now: number = Date.now(),
): number => Math.max(0, deadline.getTime() - now);

let connection: Redis | null = null;
let queue: Queue<OrderExpirationJobData> | null = null;

const getConnection = (): Redis => {
  if (!connection) {
    connection = new Redis(env.redisUrl, {
      maxRetriesPerRequest: null,
    });
    connection.on("error", (err) => {
      console.error("❌ Order expiration Redis connection error:", err.message);
    });
  }
  return connection;
};

export const getOrderExpirationQueue =
  (): Queue<OrderExpirationJobData> => {
    if (!queue) {
      queue = new Queue<OrderExpirationJobData>(
        ORDER_EXPIRATION_QUEUE_NAME,
        {
          connection: getConnection(),
          // Bounded retries with exponential backoff; failed jobs are
          // retained for inspection. The processor is idempotent, so
          // retries and duplicate deliveries are safe.
          defaultJobOptions: {
            attempts: 5,
            backoff: { type: "exponential", delay: 5000 },
            removeOnComplete: { count: 1000 },
            removeOnFail: false,
          },
        },
      );
    }
    return queue;
  };

/**
 * Best-effort enqueue of the delayed order-expiration job.
 *
 * Returns true when the job was queued, false when skipped (no deadline)
 * or when enqueueing failed. Never throws: a failed enqueue must not fail
 * an already-committed order creation. The Stage 5.3 Cron reconciliation
 * recovers missed jobs from PostgreSQL, which remains the source of truth.
 */
export const enqueueOrderExpiration = async (order: {
  id: number;
  paymentSubmissionDeadline: Date | null;
}): Promise<boolean> => {
  const deadline = order.paymentSubmissionDeadline;
  if (!deadline) {
    return false;
  }

  try {
    await getOrderExpirationQueue().add(
      ORDER_EXPIRATION_JOB_NAME,
      { orderId: order.id },
      {
        delay: calculateExpirationDelay(deadline),
        jobId: orderExpirationJobId(order.id),
      },
    );
    return true;
  } catch (error) {
    console.error(
      `Failed to enqueue order expiration job for order ${order.id}:`,
      error,
    );
    return false;
  }
};

/**
 * Closes the BullMQ queue and its dedicated Redis connection.
 * Safe to call when never initialized and safe to call repeatedly.
 * Does not touch the shared node-redis singleton client.
 */
export const closeOrderExpirationQueue = async (): Promise<void> => {
  if (queue) {
    const activeQueue = queue;
    queue = null;
    try {
      await activeQueue.close();
    } catch (error) {
      console.error("Failed to close order expiration queue:", error);
    }
  }

  if (connection) {
    const activeConnection = connection;
    connection = null;
    try {
      activeConnection.disconnect();
    } catch (error) {
      console.error(
        "Failed to disconnect order expiration Redis connection:",
        error,
      );
    }
  }
};
