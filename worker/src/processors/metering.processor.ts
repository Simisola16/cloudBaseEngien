import { prorateByHours } from '@cloudbase/billing';
import { logger, prisma, registry, resolveProviderCredentials } from '../runtime';

/**
 * Hourly idempotent usage metering and provider cost estimation.
 * Uses deterministic idempotency keys so retries never double-charge customers.
 */
export async function runMetering(): Promise<{ recordsCreated: number }> {
  const now = new Date();
  const hourBucket = now.toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  const [instances, buckets] = await Promise.all([
    prisma.databaseInstance.findMany({
      where: { status: 'ACTIVE', deletedAt: null },
      include: { provider: true, organization: true },
    }),
    prisma.storageBucket.findMany({
      where: { deletedAt: null },
      include: { provider: true },
    }),
  ]);

  let recordsCreated = 0;

  for (const inst of instances) {
    const hourlyCost = prorateByHours(inst.estimatedMonthlyCostCents ?? 0, 1);
    const computeKey = `meter:${inst.organizationId}:${inst.id}:COMPUTE_HOURS:${hourBucket}`;
    const existing = await prisma.usageRecord.findUnique({ where: { idempotencyKey: computeKey } });
    if (!existing) {
      await prisma.usageRecord.create({
        data: {
          organizationId: inst.organizationId,
          customerId: inst.createdById,
          resourceId: inst.id,
          resourceType: 'DatabaseInstance',
          providerId: inst.providerId,
          usageType: 'COMPUTE_HOURS',
          quantity: 1,
          unit: 'hour',
          recordedAt: now,
          source: 'control-plane-meter',
          estimatedCostCents: hourlyCost,
          reconciliationStatus: 'ESTIMATED',
          idempotencyKey: computeKey,
        },
      });
      recordsCreated += 1;

      if (hourlyCost > 0) {
        const costKey = `provider-cost:${inst.providerId}:${inst.id}:${hourBucket}`;
        await prisma.providerCost.upsert({
          where: { idempotencyKey: costKey },
          update: {},
          create: {
            providerId: inst.providerId,
            organizationId: inst.organizationId,
            resourceId: inst.id,
            periodStart: now,
            periodEnd: new Date(now.getTime() + 3600 * 1000),
            amountCents: hourlyCost,
            source: 'PLAN_ESTIMATE',
            reconciliationStatus: 'ESTIMATED',
            idempotencyKey: costKey,
          },
        });
      }

      for (const [period, periodStart] of [
        ['DAILY', dayStart],
        ['MONTHLY', monthStart],
      ] as const) {
        await prisma.usageSummary.upsert({
          where: {
            organizationId_period_periodStart_usageType: {
              organizationId: inst.organizationId,
              period,
              periodStart,
              usageType: 'COMPUTE_HOURS',
            },
          },
          update: { quantity: { increment: 1 }, estimatedCostCents: { increment: hourlyCost } },
          create: {
            organizationId: inst.organizationId,
            period,
            periodStart,
            usageType: 'COMPUTE_HOURS',
            quantity: 1,
            unit: 'hour',
            estimatedCostCents: hourlyCost,
          },
        });
      }
    }
  }

  // Sync Cloudflare R2 bucket usage when credentials are configured
  for (const bucket of buckets) {
    const creds = await resolveProviderCredentials(bucket.providerId, bucket.provider.code);
    if (!creds || !bucket.provider.isEnabled) continue;
    try {
      const adapter = registry.getObjectStorageProvider(bucket.provider.code, creds);
      const usage = await adapter.getBucketUsage(bucket.providerBucketName, { maxObjects: 50_000 });
      await prisma.storageBucket.update({
        where: { id: bucket.id },
        data: { objectCount: usage.objectCount, sizeBytes: BigInt(usage.sizeBytes), lastUsageSyncAt: now },
      });
      const gb = usage.sizeBytes / 1024 ** 3;
      const key = `meter:${bucket.organizationId}:${bucket.id}:OBJECT_STORAGE_GB:${hourBucket}`;
      await prisma.usageRecord.upsert({
        where: { idempotencyKey: key },
        update: {},
        create: {
          organizationId: bucket.organizationId,
          resourceId: bucket.id,
          resourceType: 'StorageBucket',
          providerId: bucket.providerId,
          usageType: 'OBJECT_STORAGE_GB',
          quantity: gb,
          unit: 'GB',
          recordedAt: now,
          source: 'cloudflare-r2',
          estimatedCostCents: 0,
          reconciliationStatus: 'ESTIMATED',
          idempotencyKey: key,
        },
      });
    } catch (err) {
      logger.warn({ bucketId: bucket.id, err: (err as Error).message }, 'Failed to sync bucket usage');
    }
  }

  // Evaluate organization budget alerts
  const orgsWithBudgets = await prisma.organization.findMany({
    where: { monthlyBudgetCents: { not: null }, deletedAt: null },
  });
  for (const org of orgsWithBudgets) {
    const monthly = await prisma.usageSummary.findMany({
      where: { organizationId: org.id, period: 'MONTHLY', periodStart: monthStart },
    });
    const spent = monthly.reduce((a, m) => a + m.estimatedCostCents, 0);
    const thresholdCents = Math.round(((org.monthlyBudgetCents ?? 0) * org.budgetAlertThresholdPercent) / 100);
    if (thresholdCents > 0 && spent >= thresholdCents) {
      await prisma.notification.create({
        data: {
          organizationId: org.id,
          type: 'usage.budget_alert',
          title: 'Monthly budget threshold reached',
          body: `Estimated usage spend ($${(spent / 100).toFixed(2)}) reached ${org.budgetAlertThresholdPercent}% of your monthly budget.`,
          metadata: { spentCents: spent, budgetCents: org.monthlyBudgetCents },
        },
      });
    }
  }

  logger.info({ recordsCreated }, 'Metering cycle completed');
  return { recordsCreated };
}
