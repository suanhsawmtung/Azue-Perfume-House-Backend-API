import { maintenanceJob } from "./maintenance.job";
import {
  startOrderExpirationReconciliation,
  stopOrderExpirationReconciliation,
} from "./order-expiration-reconciliation.job";
import { seederJob } from "./seeder.job";

/**
 * Cron activation is deliberately separate from module registration:
 * importing this module (or the Express app) only schedules tasks;
 * nothing ticks until startCronJobs() runs — which the server entrypoint
 * calls after shared Redis and the expiration Worker are ready.
 */
let cronJobsStarted = false;

export const startCronJobs = () => {
  if (cronJobsStarted) {
    return;
  }
  cronJobsStarted = true;

  maintenanceJob.start();
  startOrderExpirationReconciliation();
  seederJob.start();
};

/**
 * Stops all cron tasks. Repeat-safe. The reconciliation stop runs first
 * and waits for any in-progress pass to finish before returning, so
 * callers can safely close shared dependencies afterwards.
 */
export const stopCronJobs = async (): Promise<void> => {
  await stopOrderExpirationReconciliation();
  maintenanceJob.stop();
  seederJob.stop();
  cronJobsStarted = false;
};
