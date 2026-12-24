import { HttpStatus, Injectable } from '@nestjs/common';
import { randomToken } from '@cloudbase/security';
import { checkInstanceLimit, resolveProviderMapping } from '@cloudbase/billing';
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
      orderBy: { createdAt: 'desc' },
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
    const adminPassword = `Cb!${randomToken(18)}9a`;
    const encryptedConnection = this.appConfig.cipher.encryptJson({
      adminUsername: 'cloudbase_admin',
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

    return job;
  }
}
