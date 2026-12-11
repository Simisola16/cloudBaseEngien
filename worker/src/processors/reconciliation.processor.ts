import { ProviderError } from '@cloudbase/providers';
import { logger, prisma, registry, resolveProviderCredentials } from '../runtime';

/**
 * Periodically reconciles Cloudbase database deployment records against the
 * actual resource state reported by each configured external provider.
 */
export async function runReconciliation(): Promise<{ checked: number; drifted: number }> {
  const instances = await prisma.databaseInstance.findMany({
    where: {
      deletedAt: null,
      providerResourceId: { not: null },
      status: { in: ['PROVISIONING', 'ACTIVE', 'UPDATING', 'DELETING', 'SUSPENDED'] },
    },
    include: { provider: { include: { regions: true } } },
    take: 200,
  });

  let checked = 0;
  let drifted = 0;

  for (const inst of instances) {
    const creds = await resolveProviderCredentials(inst.providerId, inst.provider.code);
    if (!creds || !inst.provider.isEnabled) continue;

    try {
      const adapter = registry.getDatabaseProvider(inst.provider.code, creds);
      const regionRow = inst.provider.regions.find((r) => r.code === inst.region);
      const remote = await adapter.getDatabase({
        resourceId: inst.providerResourceId!,
        projectId: inst.providerProjectId ?? undefined,
        region: regionRow?.providerRegionCode ?? inst.region,
      });
      checked += 1;
      if (remote.status !== inst.status) {
        drifted += 1;
        await prisma.databaseInstance.update({
          where: { id: inst.id },
          data: {
            status: remote.status,
            host: remote.host ?? inst.host,
            port: remote.port ?? inst.port,
            statusMessage: `Reconciled with provider state: ${remote.providerState}`,
            lastReconciledAt: new Date(),
          },
        });
      } else {
        await prisma.databaseInstance.update({ where: { id: inst.id }, data: { lastReconciledAt: new Date() } });
      }
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'PROVIDER_NOT_FOUND') {
        drifted += 1;
        await prisma.databaseInstance.update({
          where: { id: inst.id },
          data: { status: 'FAILED', statusMessage: 'Resource not found at provider during reconciliation.', lastReconciledAt: new Date() },
        });
      } else {
        logger.warn({ instanceId: inst.id, err: (err as Error).message }, 'Reconciliation skipped due to provider error');
      }
    }
  }

  logger.info({ checked, drifted }, 'Reconciliation sweep finished');
  return { checked, drifted };
}
