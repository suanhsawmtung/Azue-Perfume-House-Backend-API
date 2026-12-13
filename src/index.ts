import "dotenv/config";
import { app } from "./app";
import { env } from "./config/env";
import { startCronJobs, stopCronJobs } from "./jobs";
import { closeOrderExpirationQueue } from "./jobs/order-expiration.queue";
import {
  closeOrderExpirationWorker,
  startOrderExpirationWorker,
} from "./jobs/order-expiration.worker";
import redisClient, { connectRedis } from "./config/redis";

const PORT = env.port;

let server: ReturnType<typeof app.listen> | null = null;
let isShuttingDown = false;

const gracefulShutdown = async (signal: string, exitCode = 0) => {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  console.log(`\n👋 Received ${signal}. Starting graceful shutdown...`);

  try {
    if (server) {
      const activeServer = server;
      server = null;
      await new Promise<void>((resolve) => {
        activeServer.close(() => resolve());
      });
    }
    // Shutdown order: Cron (stopped first; waits for any in-progress
    // reconciliation pass) → Worker (and its connection) → Queue (and
    // its connection) → shared node-redis singleton, last.
    await stopCronJobs();
    await closeOrderExpirationWorker();
    await closeOrderExpirationQueue();
    if (redisClient.isOpen) {
      await redisClient.quit();
    }
    console.log("👍 Clean exit accomplished.");
    process.exit(exitCode);
  } catch (err) {
    console.error("💥 Error during shutdown:", err);
    process.exit(1);
  }
};

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

// Startup readiness gate: shared Redis and the BullMQ expiration Worker
// must both be ready BEFORE the HTTP server binds, so normal traffic is
// never served without them. Any readiness failure is fatal: log, clean
// up partially initialized resources through the single shutdown-once
// path above, and exit non-zero without ever calling listen().
const startServer = async () => {
  try {
    await connectRedis();
    // connectRedis() logs and swallows connection errors, so readiness
    // is asserted explicitly — a resolved call is not proof of readiness.
    if (!redisClient.isReady) {
      throw new Error(
        "Shared Redis client is not ready after connect attempt.",
      );
    }
    // Await actual BullMQ readiness (not just construction):
    // asynchronous connection failures reject here.
    await startOrderExpirationWorker();

    if (isShuttingDown) {
      return;
    }

    // Cron activation happens only now that shared Redis and the
    // expiration Worker are ready — importing the app registers the
    // schedules but starts nothing. If binding then fails, the catch
    // below stops cron again through gracefulShutdown.
    startCronJobs();

    server = app.listen(PORT, () => {
      console.log(`Your express server is listening at port:${PORT}`);
    });
  } catch (error) {
    console.error("💥 Failed to start application services:", error);
    await gracefulShutdown("startup failure", 1);
  }
};

void startServer();
