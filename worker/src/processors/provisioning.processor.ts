import { hostname } from 'os';
import { ProviderError, type DatabaseProvider } from '@cloudbase/providers';
import type { DatabaseEngine } from '@cloudbase/shared';
import { cipher, logger, prisma, registry, resolveProviderCredentials } from '../runtime';

export interface ProvisioningMessage {
  jobId: string;
  organizationId: string;
  instanceId?: string;
  type: string;
}

const WORKER_ID = `${hostname()}-${process.pid}`;
const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_CYCLES = 180; // 30 minutes max wait

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function recordEvent(jobId: string, status: string, message: string, metadata: Record<string, unknown> = {}) {
  await prisma.deploymentJobEvent.create({
    data: { jobId, status: status as never, message, metadata: metadata as never },
  });
}

async function pollUntilReady(
  adapter: DatabaseProvider,
  ref: { resourceId: string; projectId?: string; region?: string },
  jobId: string,
  instanceId: string,
) {
  for (let i = 0; i < MAX_POLL_CYCLES; i++) {
    const state = await adapter.getDatabase(ref);
    await prisma.databaseInstance.update({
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
    if (i % 6 === 0) {
      await recordEvent(jobId, 'PROVISIONING', `Waiting for provider readiness (current provider state: ${state.providerState}).`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new ProviderError('PROVIDER_TIMEOUT', 'Timed out waiting for the provider to confirm ACTIVE state.', {
    retryable: true,
  });
}

export async function processProvisioningJob(message: ProvisioningMessage): Promise<void> {
  const job = await prisma.deploymentJob.findUnique({ where: { id: message.jobId } });
  if (!job) {
    logger.warn({ jobId: message.jobId }, 'Deployment job not found, skipping');
    return;
  }
  if (job.status === 'ACTIVE' || job.status === 'DELETED') {
    return;
  }

  // Acquire job lock
  const lockExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await prisma.deploymentJob.update({
    where: { id: job.id },
    data: {
      lockedBy: WORKER_ID,
      lockedAt: new Date(),
      lockExpiresAt,
      attempts: { increment: 1 },
      startedAt: job.startedAt ?? new Date(),
      status: job.type === 'DELETE' ? 'DELETING' : job.type === 'UPDATE' ? 'UPDATING' : 'PROVISIONING',
    },
  });

  if (!job.instanceId) {
    throw new Error('Deployment job is missing instanceId.');
  }

  const instance = await prisma.databaseInstance.findUnique({
    where: { id: job.instanceId },
    include: { provider: { include: { regions: true } }, organization: true },
  });
  if (!instance) {
    await prisma.deploymentJob.update({
      where: { id: job.id },
      data: { status: 'FAILED', errorCode: 'NOT_FOUND', errorMessage: 'Database instance no longer exists.', finishedAt: new Date() },
    });
    return;
  }

  const creds = await resolveProviderCredentials(instance.providerId, instance.provider.code);
  const adapter = registry.getDatabaseProvider(instance.provider.code, creds);
  const regionRow = instance.provider.regions.find((r) => r.code === instance.region);
  const providerRegion = regionRow?.providerRegionCode ?? instance.region;
  const payload = (job.payload ?? {}) as Record<string, unknown>;

  try {
    if (job.type === 'PROVISION') {
      await recordEvent(job.id, 'PROVISIONING', `Submitting create request to ${instance.provider.name}.`);
      const secretData = instance.encryptedConnection
        ? cipher.decryptJson<{ adminUsername?: string; adminPassword?: string }>(instance.encryptedConnection)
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

      await prisma.databaseInstance.update({
        where: { id: instance.id },
        data: {
          providerResourceId: created.resourceId,
          providerProjectId: created.projectId ?? null,
          status: created.status,
          statusMessage: `Provisioning on ${instance.provider.name} (${created.providerState}).`,
        },
      });

      // Do NOT treat create acceptance as readiness: poll provider until ACTIVE
      const confirmed =
        created.status === 'ACTIVE'
          ? created
          : await pollUntilReady(
              adapter,
              { resourceId: created.resourceId, projectId: created.projectId, region: providerRegion },
              job.id,
              instance.id,
            );

      const connInfo = await adapter
        .getConnectionInfo({ resourceId: confirmed.resourceId, projectId: confirmed.projectId, region: providerRegion })
        .catch(() => null);

      await prisma.databaseInstance.update({
        where: { id: instance.id },
        data: {
          status: 'ACTIVE',
          host: confirmed.host ?? connInfo?.host ?? null,
          port: confirmed.port ?? connInfo?.port ?? null,
          connectionMetadata: (connInfo ? { uri: connInfo.uri, endpoints: connInfo.endpoints, notes: connInfo.notes } : {}) as never,
          statusMessage: 'Deployment is active and confirmed by provider.',
          lastReconciledAt: new Date(),
        },
      });

      await prisma.databaseDeployment.updateMany({
        where: { instanceId: instance.id, version: 1 },
        data: { status: 'ACTIVE', providerDeploymentId: confirmed.resourceId, readyAt: new Date() },
      });

      await prisma.deploymentJob.update({
        where: { id: job.id },
        data: { status: 'ACTIVE', result: { resourceId: confirmed.resourceId, host: confirmed.host } as never, finishedAt: new Date(), lockedBy: null },
      });
      await recordEvent(job.id, 'ACTIVE', `Provider confirmed ${instance.name} is ACTIVE.`);

      await prisma.notification.create({
        data: {
          organizationId: instance.organizationId,
          userId: instance.createdById,
          type: 'provisioning.ready',
          title: `Deployment "${instance.name}" is ready`,
          body: `${instance.provider.name} confirmed your ${instance.engine} deployment is ACTIVE.`,
          metadata: { instanceId: instance.id },
        },
      });
    } else if (job.type === 'UPDATE') {
      if (!instance.providerResourceId || !adapter.updateDatabase) {
        throw new ProviderError('CAPABILITY_UNSUPPORTED', 'Provider does not support updating this deployment.', { retryable: false });
      }
      await recordEvent(job.id, 'UPDATING', `Applying update on ${instance.provider.name}.`);
      await adapter.updateDatabase(
        { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
        {
          tier: payload.tier as string | undefined,
          storageGb: payload.storageGb as number | undefined,
          backupRetentionDays: payload.backupRetentionDays as number | undefined,
        },
      );
      await pollUntilReady(
        adapter,
        { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
        job.id,
        instance.id,
      );
      await prisma.deploymentJob.update({ where: { id: job.id }, data: { status: 'ACTIVE', finishedAt: new Date(), lockedBy: null } });
      await recordEvent(job.id, 'ACTIVE', 'Deployment update confirmed.');
    } else if (job.type === 'DELETE') {
      if (instance.providerResourceId) {
        await recordEvent(job.id, 'DELETING', `Requesting deletion at ${instance.provider.name}.`);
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
      await prisma.databaseInstance.update({
        where: { id: instance.id },
        data: { status: 'DELETED', deletedAt: new Date(), statusMessage: 'Deleted at provider.' },
      });
      await prisma.deploymentJob.update({ where: { id: job.id }, data: { status: 'DELETED', finishedAt: new Date(), lockedBy: null } });
      await recordEvent(job.id, 'DELETED', 'Deployment deleted.');
    } else if (job.type === 'BACKUP') {
      const backupId = String(payload.backupId ?? '');
      if (!instance.providerResourceId) throw new Error('Cannot back up an instance without a provider resource id.');
      const started = await adapter.createBackup(
        { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
        { description: payload.description as string | undefined, retentionDays: instance.backupRetentionDays },
      );
      await prisma.backup.update({
        where: { id: backupId },
        data: { providerBackupId: started.backupId, status: started.status },
      });
      // Poll until provider confirms backup completion
      let finalBackup = started;
      for (let i = 0; i < 60 && finalBackup.status !== 'COMPLETED' && finalBackup.status !== 'FAILED'; i++) {
        await sleep(POLL_INTERVAL_MS);
        finalBackup = await adapter.getBackup(
          { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined, region: providerRegion },
          started.backupId,
        );
      }
      await prisma.backup.update({
        where: { id: backupId },
        data: {
          status: finalBackup.status,
          sizeBytes: finalBackup.sizeBytes ? BigInt(finalBackup.sizeBytes) : null,
          completedAt: finalBackup.status === 'COMPLETED' ? finalBackup.completedAt ?? new Date() : null,
          failureReason: finalBackup.failureReason ?? null,
        },
      });
      await prisma.deploymentJob.update({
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
      await prisma.backupRestore.update({
        where: { id: restoreId },
        data: { status: res.status === 'FAILED' ? 'FAILED' : 'COMPLETED', completedAt: new Date() },
      });
      await prisma.deploymentJob.update({ where: { id: job.id }, data: { status: 'ACTIVE', finishedAt: new Date(), lockedBy: null } });
    }
  } catch (err) {
    const providerErr = err instanceof ProviderError ? err : null;
    const code = providerErr?.code ?? 'WORKER_ERROR';
    const msg = (err as Error).message;
    const retryable = providerErr ? providerErr.retryable : false;

    await recordEvent(job.id, 'FAILED', msg, { code, retryable });

    if (!retryable || job.attempts + 1 >= job.maxAttempts) {
      await prisma.deploymentJob.update({
        where: { id: job.id },
        data: { status: 'FAILED', errorCode: code, errorMessage: msg, finishedAt: new Date(), lockedBy: null },
      });
      if (job.type === 'PROVISION') {
        await prisma.databaseInstance.update({
          where: { id: instance.id },
          data: { status: 'FAILED', statusMessage: msg },
        });
        await prisma.notification.create({
          data: {
            organizationId: instance.organizationId,
            userId: instance.createdById,
            type: 'provisioning.failed',
            title: `Deployment "${instance.name}" failed`,
            body: msg,
            metadata: { instanceId: instance.id, jobId: job.id, errorCode: code },
          },
        });
      }
      return; // Terminal failure; do not trigger BullMQ retry loop
    }
    throw err; // Retryable error -> let BullMQ back off and retry
  }
}
