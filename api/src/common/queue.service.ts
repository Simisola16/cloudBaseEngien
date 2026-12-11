import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { AppConfigService } from './config.service';
import { logger } from '../telemetry';

export const PROVISIONING_QUEUE = 'cloudbase-provisioning';
export const RECONCILIATION_QUEUE = 'cloudbase-reconciliation';
export const METERING_QUEUE = 'cloudbase-metering';
export const HEALTH_QUEUE = 'cloudbase-health';

export interface ProvisioningJobMessage {
  jobId: string;
  organizationId: string;
  instanceId?: string;
  type: string;
}

@Injectable()
export class QueueService implements OnModuleDestroy {
  private connection?: IORedis;
  private provisioningQueue?: Queue<ProvisioningJobMessage>;

  constructor(private readonly appConfig: AppConfigService) {
    const redisUrl = this.appConfig.config.redisUrl;
    if (redisUrl && !this.appConfig.config.isTest) {
      try {
        this.connection = new IORedis(redisUrl, {
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
          lazyConnect: true,
        });
        this.connection.on('error', (err) => {
          logger.warn({ err: err.message }, 'Redis connection error');
        });
        this.provisioningQueue = new Queue<ProvisioningJobMessage>(PROVISIONING_QUEUE, {
          connection: this.connection as never,
          defaultJobOptions: {
            attempts: 5,
            backoff: { type: 'exponential', delay: 3000 },
            removeOnComplete: 500,
            removeOnFail: 1000,
          },
        });
      } catch (err) {
        logger.warn({ err: (err as Error).message }, 'Failed to initialize BullMQ queues');
      }
    }
  }

  get isConfigured(): boolean {
    return Boolean(this.provisioningQueue);
  }

  async checkHealth(): Promise<{ status: 'up' | 'down' | 'unconfigured'; latencyMs?: number; detail?: string }> {
    if (!this.connection) return { status: 'unconfigured', detail: 'REDIS_URL is not configured.' };
    const start = Date.now();
    try {
      const pong = await Promise.race([
        this.connection.ping(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000)),
      ]);
      return pong === 'PONG'
        ? { status: 'up', latencyMs: Date.now() - start }
        : { status: 'down', detail: `Unexpected Redis response: ${pong}` };
    } catch (err) {
      return { status: 'down', detail: (err as Error).message };
    }
  }

  async enqueueProvisioning(message: ProvisioningJobMessage): Promise<{ enqueued: boolean; queueJobId?: string }> {
    if (!this.provisioningQueue) {
      return { enqueued: false };
    }
    try {
      const job = await this.provisioningQueue.add(message.type, message, {
        jobId: message.jobId,
      });
      return { enqueued: true, queueJobId: String(job.id ?? message.jobId) };
    } catch (err) {
      logger.error({ err: (err as Error).message, jobId: message.jobId }, 'Failed to enqueue provisioning job');
      return { enqueued: false };
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.provisioningQueue?.close().catch(() => {});
    this.connection?.disconnect();
  }
}
