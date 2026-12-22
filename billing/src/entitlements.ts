import { annualPriceCents } from '@cloudbase/shared';
import type { OverageRates, PlanEntitlements, ProviderPlanMapping } from '@cloudbase/shared';

export interface LimitCheck {
  allowed: boolean;
  limit: number | null;
  current: number;
  reason?: string;
}

/** `maxDatabaseInstances: null` means custom/unlimited (enterprise). */
export function checkInstanceLimit(entitlements: PlanEntitlements, currentInstances: number, additional = 1): LimitCheck {
  const limit = entitlements.maxDatabaseInstances;
  if (limit === null) return { allowed: true, limit: null, current: currentInstances };
  const allowed = currentInstances + additional <= limit;
  return {
    allowed,
    limit,
    current: currentInstances,
    reason: allowed ? undefined : `Your plan allows ${limit} database instance${limit === 1 ? '' : 's'}; you are using ${currentInstances}.`,
  };
}

export interface UsageSnapshot {
  storageGb: number;
  transferGb: number;
  instances: number;
}

export interface OverageBreakdown {
  storageOverageGb: number;
  transferOverageGb: number;
  extraInstances: number;
  storageCents: number;
  transferCents: number;
  instanceCents: number;
  totalCents: number;
}

export function calculateOverage(entitlements: PlanEntitlements, rates: OverageRates, usage: UsageSnapshot): OverageBreakdown {
  const storageOverageGb = entitlements.includedStorageGb === null ? 0 : Math.max(0, usage.storageGb - entitlements.includedStorageGb);
  const transferOverageGb = entitlements.includedTransferGb === null ? 0 : Math.max(0, usage.transferGb - entitlements.includedTransferGb);
  const extraInstances = entitlements.maxDatabaseInstances === null ? 0 : Math.max(0, usage.instances - entitlements.maxDatabaseInstances);
  const storageCents = Math.round(storageOverageGb * rates.storagePerGbCents);
  const transferCents = Math.round(transferOverageGb * rates.transferPerGbCents);
  const instanceCents = extraInstances * rates.extraInstanceCents;
  return {
    storageOverageGb,
    transferOverageGb,
    extraInstances,
    storageCents,
    transferCents,
    instanceCents,
    totalCents: storageCents + transferCents + instanceCents,
  };
}

export type SupportedBillingInterval = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ANNUAL';

export interface PlanPrice {
  interval: SupportedBillingInterval;
  /** Amount charged per billing interval, USD cents. Null for custom pricing. */
  amountCents: number | null;
  /** Equivalent monthly price, USD cents. */
  effectiveMonthlyCents: number | null;
  discountPercent: number;
}

export function billingIntervalDurationMs(interval: SupportedBillingInterval): number {
  switch (interval) {
    case 'DAILY':
      return 24 * 60 * 60 * 1000;
    case 'WEEKLY':
      return 7 * 24 * 60 * 60 * 1000;
    case 'ANNUAL':
      return 365 * 24 * 60 * 60 * 1000;
    case 'MONTHLY':
    default:
      return 30 * 24 * 60 * 60 * 1000;
  }
}

export function priceForInterval(
  plan: {
    monthlyPriceCents: number | null;
    dailyPriceCents?: number | null;
    weeklyPriceCents?: number | null;
    annualDiscountPercent: number;
    isCustomPricing: boolean;
  },
  interval: SupportedBillingInterval,
  customPriceCents?: number | null,
): PlanPrice {
  if (customPriceCents != null) {
    const effMonthly =
      interval === 'ANNUAL'
        ? Math.round(customPriceCents / 12)
        : interval === 'DAILY'
          ? customPriceCents * 30
          : interval === 'WEEKLY'
            ? Math.round((customPriceCents * 52) / 12)
            : customPriceCents;
    return { interval, amountCents: customPriceCents, effectiveMonthlyCents: effMonthly, discountPercent: 0 };
  }
  if (plan.isCustomPricing) {
    return { interval, amountCents: null, effectiveMonthlyCents: null, discountPercent: 0 };
  }
  if (interval === 'DAILY') {
    const daily = plan.dailyPriceCents ?? (plan.monthlyPriceCents !== null ? Math.max(100, Math.round(plan.monthlyPriceCents / 30)) : null);
    return { interval, amountCents: daily, effectiveMonthlyCents: daily !== null ? daily * 30 : null, discountPercent: 0 };
  }
  if (interval === 'WEEKLY') {
    const weekly = plan.weeklyPriceCents ?? (plan.monthlyPriceCents !== null ? Math.max(100, Math.round(plan.monthlyPriceCents / 4)) : null);
    return { interval, amountCents: weekly, effectiveMonthlyCents: weekly !== null ? weekly * 4 : null, discountPercent: 0 };
  }
  if (plan.monthlyPriceCents === null) {
    return { interval, amountCents: null, effectiveMonthlyCents: null, discountPercent: 0 };
  }
  if (interval === 'MONTHLY') {
    return { interval, amountCents: plan.monthlyPriceCents, effectiveMonthlyCents: plan.monthlyPriceCents, discountPercent: 0 };
  }
  const annual = annualPriceCents(plan.monthlyPriceCents, plan.annualDiscountPercent);
  return { interval, amountCents: annual, effectiveMonthlyCents: Math.round(annual / 12), discountPercent: plan.annualDiscountPercent };
}

export type PlanChangeKind = 'UPGRADE' | 'DOWNGRADE' | 'LATERAL' | 'REQUIRES_CONTACT';

export function classifyPlanChange(
  from: { monthlyPriceCents: number | null; isCustomPricing: boolean },
  to: { monthlyPriceCents: number | null; isCustomPricing: boolean },
): PlanChangeKind {
  if (to.isCustomPricing || to.monthlyPriceCents === null) return 'REQUIRES_CONTACT';
  const fromPrice = from.isCustomPricing || from.monthlyPriceCents === null ? Number.POSITIVE_INFINITY : from.monthlyPriceCents;
  if (to.monthlyPriceCents > fromPrice) return 'UPGRADE';
  if (to.monthlyPriceCents < fromPrice) return 'DOWNGRADE';
  return 'LATERAL';
}

/** A downgrade is only allowed when current usage fits inside the target plan's entitlements. */
export function canDowngrade(target: PlanEntitlements, usage: UsageSnapshot): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (target.maxDatabaseInstances !== null && usage.instances > target.maxDatabaseInstances) {
    reasons.push(`You have ${usage.instances} database instances; the target plan allows ${target.maxDatabaseInstances}. Delete instances first.`);
  }
  return { allowed: reasons.length === 0, reasons };
}

/**
 * Looks up the provider-specific resource mapping for a plan. Retail plans are never tied to one
 * fixed provider cluster size: if an administrator has not mapped the plan for a provider/engine,
 * the plan cannot be provisioned there.
 */
export function resolveProviderMapping(mappings: ProviderPlanMapping[], providerCode: string, engine?: string): ProviderPlanMapping | undefined {
  return (
    mappings.find((m) => m.providerCode === providerCode && (!engine || !m.engine || m.engine === engine)) ?? undefined
  );
}

export interface MarginResult {
  retailMonthlyCents: number;
  providerCostCents: number;
  marginCents: number;
  /** Percentage of retail revenue; null when retail is zero or unknown. */
  marginPercent: number | null;
}

export function estimateMargin(retailMonthlyCents: number, providerCostCents: number): MarginResult {
  const marginCents = retailMonthlyCents - providerCostCents;
  return {
    retailMonthlyCents,
    providerCostCents,
    marginCents,
    marginPercent: retailMonthlyCents > 0 ? Math.round((marginCents / retailMonthlyCents) * 1000) / 10 : null,
  };
}

/** Prorates a monthly cost by hours used inside a 30-day reference month (730h/month for providers billing hourly). */
export function prorateByHours(monthlyCents: number, hours: number, hoursInMonth = 730): number {
  return Math.round((monthlyCents * Math.max(0, hours)) / hoursInMonth);
}
