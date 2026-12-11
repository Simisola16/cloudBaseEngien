import { logger, prisma, registry, resolveProviderCredentials } from '../runtime';

/**
 * Periodically checks configured providers via testConnection().
 * Providers lacking credentials remain honestly marked UNCONFIGURED.
 */
export async function runProviderHealthChecks(): Promise<void> {
  const providers = await prisma.provider.findMany();
  const now = new Date();

  for (const p of providers) {
    const creds = await resolveProviderCredentials(p.id, p.code);
    if (!creds || !registry.has(p.code) || registry.missingCredentialFields(p.code, creds).length > 0) {
      await prisma.provider.update({
        where: { id: p.id },
        data: { healthStatus: 'UNCONFIGURED', lastHealthCheckAt: now, lastHealthError: null },
      });
      continue;
    }

    try {
      const adapter = registry.createAdapter(p.code, creds);
      const res = await adapter.testConnection();
      await prisma.provider.update({
        where: { id: p.id },
        data: {
          healthStatus: res.status,
          lastHealthCheckAt: now,
          lastHealthError: null,
          lastHealthLatencyMs: res.latencyMs,
        },
      });
    } catch (err) {
      const message = (err as Error).message;
      await prisma.provider.update({
        where: { id: p.id },
        data: { healthStatus: 'OUTAGE', lastHealthCheckAt: now, lastHealthError: message },
      });
      logger.warn({ provider: p.code, err: message }, 'Provider health check failed');
    }
  }
}
