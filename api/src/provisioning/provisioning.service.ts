import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { randomToken } from '@cloudbase/security';
import { checkInstanceLimit, resolveProviderMapping } from '@cloudbase/billing';
import { ProviderError, type DatabaseProvider } from '@cloudbase/providers';
import {
  createDatabaseSchema,
  type DatabaseEngine,
  type PlanEntitlements,
  type ProviderPlanMapping,
} from '@cloudbase/shared';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { QueueService } from '../common/queue.service';
import { ProviderRuntimeService } from '../common/provider-runtime.service';
import { AppError } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class ProvisioningService {
  private readonly logger = new Logger(ProvisioningService.name);
  private readonly inlineRunning = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly queue: QueueService,
    private readonly runtime: ProviderRuntimeService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async requestDatabaseProvision(params: {
    organizationId: string;
    actorId: string;
    actorType: 'USER' | 'API_KEY';
    rawInput: unknown;
    idempotencyKey?: string;
    ip?: string;
    requestId?: string;
  }) {
    const input = createDatabaseSchema.parse(params.rawInput);
    const idempotencyKey =
      params.idempotencyKey?.trim() || `provision:${input.provider}:${input.name}:${input.region}`;

    // 1. Idempotency check: duplicate request collapses into the existing job
    const existingJob = await this.prisma.deploymentJob.findUnique({
      where: { organizationId_idempotencyKey: { organizationId: params.organizationId, idempotencyKey } },
      include: { instance: { include: { provider: true, plan: true } } },
    });
    if (existingJob && existingJob.instance) {
      return {
        deduplicated: true,
        instance: existingJob.instance,
        job: existingJob,
      };
    }

    // 2. Validate organization status
    const org = await this.prisma.organization.findUnique({ where: { id: params.organizationId } });
    if (!org || org.deletedAt) {
      throw new AppError('NOT_FOUND', 'Organization not found.', HttpStatus.NOT_FOUND);
    }
    if (org.status === 'SUSPENDED') {
      throw new AppError('ACCOUNT_SUSPENDED', org.suspendedReason || 'Organization is suspended.', HttpStatus.FORBIDDEN);
    }

    // 3. Validate active subscription & plan limits
    const subscription = await this.prisma.subscription.findFirst({
      where: { organizationId: params.organizationId, status: { in: ['ACTIVE', 'TRIALING'] } },
      include: { plan: true },
      orderBy: { updatedAt: 'desc' },
    });
    if (!subscription) {
      throw new AppError(
        'PAYMENT_REQUIRED',
        'An active subscription is required before provisioning infrastructure.',
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    const activeCount = await this.prisma.databaseInstance.count({
      where: {
        organizationId: params.organizationId,
        deletedAt: null,
        status: { notIn: ['DELETED', 'FAILED'] },
      },
    });
    const entitlements = subscription.plan.entitlements as unknown as PlanEntitlements;
    const limitCheck = checkInstanceLimit(entitlements, activeCount, 1);
    if (!limitCheck.allowed) {
      throw new AppError('PLAN_LIMIT_REACHED', limitCheck.reason || 'Database instance limit reached.', HttpStatus.PAYMENT_REQUIRED);
    }

    // 4. Validate provider, availability, engine & region
    const provider = await this.prisma.provider.findUnique({
      where: { code: input.provider },
      include: { regions: true },
    });
    if (!provider || provider.kind !== 'DATABASE') {
      throw new AppError('NOT_FOUND', `Database provider "${input.provider}" was not found.`, HttpStatus.NOT_FOUND);
    }
    const availability = await this.runtime.computeAvailability(provider);
    if (availability === 'AWAITING_CREDENTIALS') {
      throw new AppError(
        'PROVIDER_UNCONFIGURED',
        `${provider.name} is currently awaiting credentials from a platform administrator and cannot provision resources yet.`,
        HttpStatus.CONFLICT,
      );
    }
    if (availability !== 'AVAILABLE') {
      throw new AppError(
        'PROVIDER_UNAVAILABLE',
        `${provider.name} is currently ${availability.toLowerCase()} and unavailable for new deployments.`,
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    if (provider.capacityLimit !== null) {
      const providerCount = await this.prisma.databaseInstance.count({
        where: { providerId: provider.id, deletedAt: null, status: { notIn: ['DELETED', 'FAILED'] } },
      });
      if (providerCount >= provider.capacityLimit) {
        throw new AppError('CONFLICT', `${provider.name} has reached its configured platform capacity limit.`, HttpStatus.CONFLICT);
      }
    }

    const caps = this.runtime.registry.getCapabilities(provider.code);
    const engine: DatabaseEngine = (input.engine ?? caps.engines[0]) as DatabaseEngine;
    if (!caps.engines.includes(engine)) {
      throw new AppError('CAPABILITY_UNSUPPORTED', `${provider.name} does not support engine ${engine}.`, HttpStatus.CONFLICT);
    }

    const regionRow = provider.regions.find((r) => r.code === input.region && r.isEnabled);
    if (!regionRow) {
      throw new AppError('VALIDATION_FAILED', `Region "${input.region}" is not enabled for ${provider.name}.`, HttpStatus.BAD_REQUEST);
    }

    // 5. Resolve provider-specific tier mapping from retail plan
    const targetPlan = input.plan
      ? (await this.prisma.subscriptionPlan.findUnique({ where: { code: input.plan } })) ?? subscription.plan
      : subscription.plan;
    const mappings = (targetPlan.providerMappings as unknown as ProviderPlanMapping[]) ?? [];
    const mapping = resolveProviderMapping(mappings, provider.code, engine);
    const resolvedTier = input.tier ?? mapping?.providerTier ?? 'default';
    const resolvedStorageGb = input.storageGb ?? mapping?.storageGb ?? 10;

    // 6. Generate initial admin credentials (stored encrypted, never logged)
    const adminPassword = `Do!${randomToken(18)}9a`;
    const encryptedConnection = this.appConfig.cipher.encryptJson({
      adminUsername: 'orbit_admin',
      adminPassword,
    });

    // 7. Create instance (PENDING -> QUEUED), deployment v1, and DeploymentJob
    const instance = await this.prisma.databaseInstance.create({
      data: {
        organizationId: params.organizationId,
        createdById: params.actorId,
        providerId: provider.id,
        planId: targetPlan.id,
        name: input.name,
        engine,
        region: regionRow.code,
        tier: resolvedTier,
        storageGb: resolvedStorageGb,
        highAvailability: Boolean(input.highAvailability),
        status: 'QUEUED',
        statusMessage: `Queued for provisioning on ${provider.name} (${regionRow.displayName}).`,
        encryptedConnection,
        estimatedMonthlyCostCents: mapping?.estimatedMonthlyCostCents ?? null,
      },
      include: { provider: true, plan: true },
    });

    await this.prisma.databaseDeployment.create({
      data: {
        instanceId: instance.id,
        version: 1,
        status: 'QUEUED',
        config: {
          provider: provider.code,
          providerRegionCode: regionRow.providerRegionCode,
          engine,
          tier: resolvedTier,
          storageGb: resolvedStorageGb,
          highAvailability: Boolean(input.highAvailability),
        } as never,
        estimatedMonthlyCostCents: mapping?.estimatedMonthlyCostCents ?? null,
      },
    });

    const job = await this.prisma.deploymentJob.create({
      data: {
        organizationId: params.organizationId,
        instanceId: instance.id,
        type: 'PROVISION',
        status: 'QUEUED',
        idempotencyKey,
        requestedById: params.actorId,
        timeoutAt: new Date(Date.now() + 45 * 60 * 1000),
        payload: {
          providerCode: provider.code,
          providerRegionCode: regionRow.providerRegionCode,
          engine,
          tier: resolvedTier,
          storageGb: resolvedStorageGb,
          highAvailability: Boolean(input.highAvailability),
        } as never,
      },
    });

    await this.prisma.deploymentJobEvent.create({
      data: {
        jobId: job.id,
        status: 'QUEUED',
        message: `Provisioning job queued for ${instance.name} on ${provider.name}.`,
      },
    });

    const enqueued = await this.queue.enqueueProvisioning({
      jobId: job.id,
      organizationId: params.organizationId,
      instanceId: instance.id,
      type: 'PROVISION',
    });

    if (enqueued.queueJobId) {
      await this.prisma.deploymentJob.update({
        where: { id: job.id },
        data: { queueJobId: enqueued.queueJobId },
      });
    }

    await this.audit.log({
      actorId: params.actorId,
      actorType: params.actorType,
      organizationId: params.organizationId,
      action: 'database.provision.requested',
      resourceType: 'DatabaseInstance',
      resourceId: instance.id,
      metadata: { provider: provider.code, engine, region: regionRow.code, tier: resolvedTier, jobId: job.id },
      ipAddress: params.ip,
      requestId: params.requestId,
    });

    await this.notifications.create({
      organizationId: params.organizationId,
      userId: params.actorId,
      type: 'provisioning.queued',
      title: `Deployment "${instance.name}" queued`,
      body: `Database Orbit has queued your ${engine} deployment on ${provider.name}. Readiness will update once confirmed by the provider.`,
      metadata: { instanceId: instance.id, jobId: job.id },
    });

    this.triggerInlineIfEnabled(job.id);

    return { deduplicated: false, instance, job };
  }

  async enqueueJob(params: {
    organizationId: string;
    instanceId: string;
    actorId: string;
    actorType: 'USER' | 'API_KEY';
    type: 'UPDATE' | 'DELETE' | 'BACKUP' | 'RESTORE' | 'ROTATE_CREDENTIALS';
    idempotencyKey: string;
    payload: Record<string, unknown>;
    ip?: string;
    requestId?: string;
  }) {
    const existing = await this.prisma.deploymentJob.findUnique({
      where: { organizationId_idempotencyKey: { organizationId: params.organizationId, idempotencyKey: params.idempotencyKey } },
    });
    if (existing) return existing;

    const job = await this.prisma.deploymentJob.create({
      data: {
        organizationId: params.organizationId,
        instanceId: params.instanceId,
        type: params.type,
        status: 'QUEUED',
        idempotencyKey: params.idempotencyKey,
        requestedById: params.actorId,
        timeoutAt: new Date(Date.now() + 30 * 60 * 1000),
        payload: params.payload as never,
      },
    });

    await this.prisma.deploymentJobEvent.create({
      data: { jobId: job.id, status: 'QUEUED', message: `${params.type} job queued.` },
    });

    const enqueued = await this.queue.enqueueProvisioning({
      jobId: job.id,
      organizationId: params.organizationId,
      instanceId: params.instanceId,
      type: params.type,
    });
    if (enqueued.queueJobId) {
      await this.prisma.deploymentJob.update({ where: { id: job.id }, data: { queueJobId: enqueued.queueJobId } });
    }

    await this.audit.log({
      actorId: params.actorId,
      actorType: params.actorType,
      organizationId: params.organizationId,
      action: `database.job.${params.type.toLowerCase()}`,
      resourceType: 'DeploymentJob',
      resourceId: job.id,
      metadata: { instanceId: params.instanceId, type: params.type },
      ipAddress: params.ip,
      requestId: params.requestId,
    });

    this.triggerInlineIfEnabled(job.id);

    return job;
  }

  /**
   * Executes provisioning jobs asynchronously inside the API process when no dedicated
   * background worker service is attached (default enabled; set RUN_INLINE_PROVISIONER=false
   * when running the standalone BullMQ worker).
   */
  triggerInlineIfEnabled(jobId: string): void {
    if (process.env.APP_ENV === 'test' || process.env.RUN_INLINE_PROVISIONER === 'false') {
      return;
    }
    if (this.inlineRunning.has(jobId)) return;
    setImmediate(() => {
      void this.executeJobInline(jobId);
    });
  }

  private async recordJobEvent(jobId: string, status: string, message: string, metadata: Record<string, unknown> = {}) {
    await this.prisma.deploymentJobEvent.create({
      data: { jobId, status: status as never, message, metadata: metadata as never },
    });
  }

  private async pollUntilReady(
    adapter: DatabaseProvider,
    ref: { resourceId: string; projectId?: string; region?: string },
    jobId: string,
    instanceId: string,
  ) {
    const maxCycles = 36; // up to ~3 minutes inline
    for (let i = 0; i < maxCycles; i++) {
      const state = await adapter.getDatabase(ref);
      await this.prisma.databaseInstance.update({
        where: { id: instanceId },
        data: {
          status: state.status,
          host: state.host ?? undefined,
          port: state.port ?? undefined,
          lastReconciledAt: new Date(),
          statusMessage: `Provider state: ${state.providerState}`,
        },
      });
      if (state.status === 'ACTIVE') return state;
      if (state.status === 'FAILED') {
        throw new ProviderError('PROVIDER_UNKNOWN', `Provider reported failed deployment state: ${state.providerState}`, {
          retryable: false,
        });
      }
      if (i % 4 === 0) {
        await this.recordJobEvent(jobId, 'PROVISIONING', `Waiting for provider readiness (state: ${state.providerState}).`);
      }
      await new Promise((r) => setTimeout(r, 5_000));
    }
    throw new ProviderError('PROVIDER_TIMEOUT', 'Timed out waiting for the provider to confirm ACTIVE state.', {
      retryable: true,
    });
  }

  async executeJobInline(jobId: string): Promise<void> {
    if (this.inlineRunning.has(jobId)) return;
    this.inlineRunning.add(jobId);

    try {
      const job = await this.prisma.deploymentJob.findUnique({ where: { id: jobId } });
      if (!job) return;
      if (job.status === 'ACTIVE' || job.status === 'DELETED') return;
      if (job.lockedBy && job.lockExpiresAt && job.lockExpiresAt.getTime() > Date.now()) {
        return; // Another worker already holds the lock
      }

      const lockId = `api-inline-${process.pid}`;
      await this.prisma.deploymentJob.update({
        where: { id: job.id },
        data: {
          lockedBy: lockId,
          lockedAt: new Date(),
          lockExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
          attempts: { increment: 1 },
          startedAt: job.startedAt ?? new Date(),
          status: job.type === 'DELETE' ? 'DELETING' : job.type === 'UPDATE' ? 'UPDATING' : 'PROVISIONING',
        },
      });

      if (!job.instanceId) return;
      const instance = await this.prisma.databaseInstance.findUnique({
        where: { id: job.instanceId },
        include: { provider: { include: { regions: true } }, organization: true },
      });
      if (!instance) {
        await this.prisma.deploymentJob.update({
          where: { id: job.id },
          data: { status: 'FAILED', errorCode: 'NOT_FOUND', errorMessage: 'Database instance no longer exists.', finishedAt: new Date(), lockedBy: null },
        });
        return;
      }

      const adapter = await this.runtime.getDatabaseAdapter(instance.provider);
      const regionRow = instance.provider.regions.find((r) => r.code === instance.region);
      const providerRegion = regionRow?.providerRegionCode ?? instance.region;
      const payload = (job.payload ?? {}) as Record<string, unknown>;

      try {
        if (job.type === 'PROVISION') {
          await this.recordJobEvent(job.id, 'PROVISIONING', `Submitting deployment request to ${instance.provider.name}.`);
          const secretData = instance.encryptedConnection
            ? this.appConfig.cipher.decryptJson<{ adminUsername?: string; adminPassword?: string }>(instance.encryptedConnection)
            : {};

          const created = await adapter.createDatabase({
            name: instance.name,
            engine: instance.engine as DatabaseEngine,
            region: providerRegion,
            tier: instance.tier ?? 'default',
            storageGb: instance.storageGb ?? undefined,
            highAvailability: instance.highAvailability,
            backupRetentionDays: instance.backupRetentionDays,
            adminUsername: secretData.adminUsername,
            adminPassword: secretData.adminPassword,
            organizationId: instance.organizationId,
            organizationName: instance.organization.name,
          });

          await this.prisma.databaseInstance.update({
            where: { id: instance.id },
            data: {
              providerResourceId: created.resourceId,
              providerProjectId: created.projectId ?? null,
              host: created.host ?? null,
              port: created.port ?? null,
              status: created.status,
              statusMessage: `Provisioning on ${instance.provider.name} (${created.providerState}).`,
            },
          });

          const confirmed =
            created.status === 'ACTIVE'
              ? created
              : await this.pollUntilReady(
                  adapter,
                  { resourceId: created.resourceId, projectId: created.projectId, region: providerRegion },
                  job.id,
                  instance.id,
                );

          const connInfo = await adapter
            .getConnectionInfo({ resourceId: confirmed.resourceId, projectId: confirmed.projectId, region: providerRegion })
            .catch(() => null);

          await this.prisma.databaseInstance.update({
            where: { id: instance.id },
            data: {
              status: 'ACTIVE',
              host: confirmed.host ?? connInfo?.host ?? null,
              port: confirmed.port ?? connInfo?.port ?? null,
              connectionMetadata: (connInfo
                ? {
                    uri: connInfo.uri,
                    database: connInfo.database,
                    username: connInfo.username,
                    endpoints: connInfo.endpoints,
                    notes: connInfo.notes,
                  }
                : {}) as never,
              statusMessage: 'Deployment is active and confirmed by provider.',
              lastReconciledAt: new Date(),
            },
          });

          await this.prisma.databaseDeployment.updateMany({
            where: { instanceId: instance.id, version: 1 },
            data: { status: 'ACTIVE', providerDeploymentId: confirmed.resourceId, readyAt: new Date() },
          });

          await this.prisma.deploymentJob.update({
            where: { id: job.id },
            data: {
              status: 'ACTIVE',
              result: { resourceId: confirmed.resourceId, host: confirmed.host, port: confirmed.port } as never,
              finishedAt: new Date(),
              lockedBy: null,
            },
          });
          await this.recordJobEvent(job.id, 'ACTIVE', `${instance.provider.name} confirmed "${instance.name}" is ACTIVE.`);

          await this.notifications.create({
            organizationId: instance.organizationId,
            userId: instance.createdById ?? undefined,
            type: 'provisioning.ready',
            title: `Deployment "${instance.name}" is ready`,
            body: `Your ${instance.engine} deployment on ${instance.provider.name} is live at ${confirmed.host ?? 'your endpoint'}:${confirmed.port ?? ''}. Open Connect in Database Orbit to copy your connection string.`,
            metadata: { instanceId: instance.id, host: confirmed.host, port: confirmed.port },
          });
        } else if (job.type === 'UPDATE') {
          if (!instance.providerResourceId || !adapter.updateDatabase) {
            throw new ProviderError('CAPABILITY_UNSUPPORTED', 'Provider does not support updating this deployment.', { retryable: false });
          }
          await this.recordJobEvent(job.id, 'UPDATING', `Applying update on ${instance.provider.name}.`);
          await adapter.updateDatabase(
            { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
            {
              tier: payload.tier as string | undefined,
              storageGb: payload.storageGb as number | undefined,
              backupRetentionDays: payload.backupRetentionDays as number | undefined,
            },
          );
          await this.pollUntilReady(
            adapter,
            { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
            job.id,
            instance.id,
          );
          if (payload.tier || payload.storageGb) {
            await this.prisma.databaseInstance.update({
              where: { id: instance.id },
              data: {
                ...(payload.tier ? { tier: String(payload.tier) } : {}),
                ...(payload.storageGb ? { storageGb: Number(payload.storageGb) } : {}),
              },
            });
          }
          await this.prisma.deploymentJob.update({ where: { id: job.id }, data: { status: 'ACTIVE', finishedAt: new Date(), lockedBy: null } });
          await this.recordJobEvent(job.id, 'ACTIVE', 'Deployment update confirmed.');
        } else if (job.type === 'DELETE') {
          if (instance.providerResourceId) {
            await this.recordJobEvent(job.id, 'DELETING', `Removing deployment from ${instance.provider.name}.`);
            try {
              await adapter.deleteDatabase({
                resourceId: instance.providerResourceId,
                projectId: instance.providerProjectId ?? undefined,
                region: providerRegion,
              });
            } catch (err) {
              if (!(err instanceof ProviderError && err.code === 'PROVIDER_NOT_FOUND')) throw err;
            }
          }
          await this.prisma.databaseInstance.update({
            where: { id: instance.id },
            data: { status: 'DELETED', deletedAt: new Date(), statusMessage: 'Deleted at provider.' },
          });
          await this.prisma.deploymentJob.update({ where: { id: job.id }, data: { status: 'DELETED', finishedAt: new Date(), lockedBy: null } });
          await this.recordJobEvent(job.id, 'DELETED', 'Deployment deleted.');
        } else if (job.type === 'BACKUP') {
          const backupId = String(payload.backupId ?? '');
          if (!instance.providerResourceId) throw new Error('Cannot back up an instance without a provider resource id.');
          const started = await adapter.createBackup(
            { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
            { description: payload.description as string | undefined, retentionDays: instance.backupRetentionDays },
          );
          await this.prisma.backup.update({
            where: { id: backupId },
            data: { providerBackupId: started.backupId, status: started.status },
          });
          let finalBackup = started;
          for (let i = 0; i < 24 && finalBackup.status !== 'COMPLETED' && finalBackup.status !== 'FAILED'; i++) {
            await new Promise((r) => setTimeout(r, 5_000));
            finalBackup = await adapter.getBackup(
              { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
              started.backupId,
            );
          }
          await this.prisma.backup.update({
            where: { id: backupId },
            data: {
              status: finalBackup.status,
              sizeBytes: finalBackup.sizeBytes ? BigInt(finalBackup.sizeBytes) : null,
              completedAt: finalBackup.status === 'COMPLETED' ? finalBackup.completedAt ?? new Date() : null,
              failureReason: finalBackup.failureReason ?? null,
            },
          });
          await this.prisma.deploymentJob.update({
            where: { id: job.id },
            data: { status: finalBackup.status === 'COMPLETED' ? 'ACTIVE' : 'FAILED', finishedAt: new Date(), lockedBy: null },
          });
        } else if (job.type === 'RESTORE') {
          const restoreId = String(payload.restoreId ?? '');
          const providerBackupId = String(payload.providerBackupId ?? '');
          if (!instance.providerResourceId || !providerBackupId) throw new Error('Missing provider resource or backup identifier.');
          const res = await adapter.restoreBackup(
            { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
            providerBackupId,
          );
          await this.prisma.backupRestore.update({
            where: { id: restoreId },
            data: { status: res.status === 'FAILED' ? 'FAILED' : 'COMPLETED', completedAt: new Date() },
          });
          await this.prisma.deploymentJob.update({ where: { id: job.id }, data: { status: 'ACTIVE', finishedAt: new Date(), lockedBy: null } });
        }
      } catch (err) {
        const providerErr = err instanceof ProviderError ? err : null;
        const code = providerErr?.code ?? 'PROVISIONING_ERROR';
        const msg = (err as Error).message;
        this.logger.error(`Inline job ${job.id} (${job.type}) failed: ${msg}`);

        await this.recordJobEvent(job.id, 'FAILED', msg, { code });
        await this.prisma.deploymentJob.update({
          where: { id: job.id },
          data: { status: 'FAILED', errorCode: code, errorMessage: msg, finishedAt: new Date(), lockedBy: null },
        });
        if (job.type === 'PROVISION') {
          await this.prisma.databaseInstance.update({
            where: { id: instance.id },
            data: { status: 'FAILED', statusMessage: msg },
          });
          await this.notifications.create({
            organizationId: instance.organizationId,
            userId: instance.createdById ?? undefined,
            type: 'provisioning.failed',
            title: `Deployment "${instance.name}" failed`,
            body: msg,
            metadata: { instanceId: instance.id, jobId: job.id, errorCode: code },
          });
        } else if (job.type === 'BACKUP' && payload.backupId) {
          await this.prisma.backup.update({
            where: { id: String(payload.backupId) },
            data: { status: 'FAILED', failureReason: msg },
          });
        } else if (job.type === 'RESTORE' && payload.restoreId) {
          await this.prisma.backupRestore.update({
            where: { id: String(payload.restoreId) },
            data: { status: 'FAILED', failureReason: msg },
          });
        }
      }
    } catch (outerErr) {
      this.logger.error(`Unexpected inline provisioner error for job ${jobId}: ${(outerErr as Error).message}`);
    } finally {
      this.inlineRunning.delete(jobId);
    }
  }
}
