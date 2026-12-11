import { Queue } from 'bullmq';
import type IORedis from 'ioredis';
import { logger } from '../runtime';

export const PROVISIONING_QUEUE = 'cloudbase-provisioning';
export const RECONCILIATION_QUEUE = 'cloudbase-reconciliation';
export const METERING_QUEUE = 'cloudbase-metering';
export const HEALTH_QUEUE = 'cloudbase-health';

export async function registerSchedules(connection: IORedis): Promise<Queue[]> {
  const reconciliationQueue = new Queue(RECONCILIATION_QUEUE, { connection: connection as never });
  const meteringQueue = new Queue(METERING_QUEUE, { connection: connection as never });
  const healthQueue = new Queue(HEALTH_QUEUE, { connection: connection as never });

  await reconciliationQueue.upsertJobScheduler('reconcile-every-5m', { every: 5 * 60 * 1000 }, { name: 'reconcile' });
  await meteringQueue.upsertJobScheduler('meter-hourly', { every: 60 * 60 * 1000 }, { name: 'meter' });
  await healthQueue.upsertJobScheduler('health-every-5m', { every: 5 * 60 * 1000 }, { name: 'health' });

  logger.info('Registered recurring schedulers (reconciliation, metering, provider health)');
  return [reconciliationQueue, meteringQueue, healthQueue];
}
