import { maintenanceJob } from "./maintenance.job";
import { orderExpirationReconciliationJob } from "./order-expiration-reconciliation.job";
import { seederJob } from "./seeder.job";

export const startCronJobs = () => {
  maintenanceJob.start();
  orderExpirationReconciliationJob.start();
  seederJob.start();
};
