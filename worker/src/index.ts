import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { logger, prisma, workerConfig } from './runtime';
import { processProvisioningJob, type ProvisioningMessage } from './processors/provisioning.processor';
import { runReconciliation } from './processors/reconciliation.processor';
import { runMetering } from './processors/metering.processor';
import { runProviderHealthChecks } from './processors/health.processor';
import {
  HEALTH_QUEUE,
  METERING_QUEUE,
  PROVISIONING_QUEUE,
  RECONCILIATION_QUEUE,
  registerSchedules,
} from './schedulers';

async function start() {
  if (!workerConfig.redisUrl) {
    logger.error('REDIS_URL is required to run the Cloudbase background worker.');
    process.exit(1);
  }

  const connection = new IORedis(workerConfig.redisUrl, { maxRetriesPerRequest: null });
  const scheduledQueues = await registerSchedules(connection);

  const provisioningWorker = new Worker<ProvisioningMessage>(
    PROVISIONING_QUEUE,
    async (job) => processProvisioningJob(job.data),
    { connection: connection as never, concurrency: 4 },
  );

  const reconciliationWorker = new Worker(
    RECONCILIATION_QUEUE,
    async () => runReconciliation(),
    { connection: connection as never, concurrency: 1 },
  );

  const meteringWorker = new Worker(
    METERING_QUEUE,
    async () => runMetering(),
    { connection: connection as never, concurrency: 1 },
  );

  const healthWorker = new Worker(
    HEALTH_QUEUE,
    async () => runProviderHealthChecks(),
    { connection: connection as never, concurrency: 1 },
  );

  for (const w of [provisioningWorker, reconciliationWorker, meteringWorker, healthWorker]) {
    w.on('failed', (job, err) => {
      logger.error({ queue: w.name, jobId: job?.id, err: err.message }, 'Worker job failed');
    });
  }

  logger.info('Cloudbase BullMQ worker online');

  const shutdown = async () => {
    logger.info('Shutting down Cloudbase worker');
    await Promise.all([
      provisioningWorker.close(),
      reconciliationWorker.close(),
      meteringWorker.close(),
      healthWorker.close(),
      ...scheduledQueues.map((q) => q.close()),
    ]);
    connection.disconnect();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  logger.error({ err: (err as Error).message }, 'Worker crashed on startup');
  process.exit(1);
});
