import { BillingLedgerEntryType } from '@cloudbase/shared';

export interface LedgerEntryLike {
  type: string;
  amountCents: number;
  isFinal: boolean;
  organizationId?: string | null;
  idempotencyKey?: string;
}

/** Deterministic ledger idempotency key, e.g. ledgerKey('invoice', 'in_123') => "invoice:in_123". */
export function ledgerKey(...parts: Array<string | number>): string {
  return parts.map((p) => String(p).trim()).join(':');
}

export interface LedgerSummary {
  subscriptionChargesCents: number;
  usageChargesCents: number;
  creditsCents: number;
  refundsCents: number;
  adjustmentsCents: number;
  providerCostsCents: number;
  /** Customer-facing net: charges + adjustments - credits - refunds (provider costs excluded). */
  netRevenueCents: number;
  /** Net revenue minus provider costs. */
  grossMarginCents: number;
  estimatedCents: number;
  finalizedCents: number;
}

/**
 * Credits and refunds are stored as negative amounts. This summary reports them as positive
 * magnitudes and keeps estimated (non-final) charges apart from finalized ones so the UI never
 * presents an estimate as a bill.
 */
export function summarizeLedger(entries: LedgerEntryLike[]): LedgerSummary {
  let subscription = 0;
  let usage = 0;
  let credits = 0;
  let refunds = 0;
  let adjustments = 0;
  let provider = 0;
  let estimated = 0;
  let finalized = 0;

  for (const e of entries) {
    switch (e.type) {
      case BillingLedgerEntryType.SUBSCRIPTION_CHARGE:
        subscription += e.amountCents;
        break;
      case BillingLedgerEntryType.USAGE_CHARGE:
        usage += e.amountCents;
        break;
      case BillingLedgerEntryType.CREDIT:
        credits += Math.abs(e.amountCents);
        break;
      case BillingLedgerEntryType.REFUND:
        refunds += Math.abs(e.amountCents);
        break;
      case BillingLedgerEntryType.ADJUSTMENT:
        adjustments += e.amountCents;
        break;
      case BillingLedgerEntryType.PROVIDER_COST:
        provider += Math.abs(e.amountCents);
        break;
      default:
        break; // INVOICE entries are documents, not amounts, and are excluded from totals.
    }
    if (e.type === BillingLedgerEntryType.USAGE_CHARGE || e.type === BillingLedgerEntryType.SUBSCRIPTION_CHARGE) {
      if (e.isFinal) finalized += e.amountCents;
      else estimated += e.amountCents;
    }
  }

  const net = subscription + usage + adjustments - credits - refunds;
  return {
    subscriptionChargesCents: subscription,
    usageChargesCents: usage,
    creditsCents: credits,
    refundsCents: refunds,
    adjustmentsCents: adjustments,
    providerCostsCents: provider,
    netRevenueCents: net,
    grossMarginCents: net - provider,
    estimatedCents: estimated,
    finalizedCents: finalized,
  };
}

/**
 * Idempotent posting: given existing keys, returns only the entries that are not yet in the ledger.
 * Prevents double-charging when a webhook or metering run is retried.
 */
export function filterNewEntries<T extends { idempotencyKey: string }>(candidates: T[], existingKeys: Iterable<string>): T[] {
  const seen = new Set(existingKeys);
  const out: T[] = [];
  for (const c of candidates) {
    if (seen.has(c.idempotencyKey)) continue;
    seen.add(c.idempotencyKey);
    out.push(c);
  }
  return out;
}

export interface UsageCostReconciliation {
  estimatedCents: number;
  finalCents: number;
  /** finalCents - estimatedCents; positive means the customer is owed an additional charge. */
  deltaCents: number;
  needsAdjustment: boolean;
}

/** Compares what was estimated during the period with the final amount computed at period close. */
export function reconcileUsageCharge(estimatedCents: number, finalCents: number, toleranceCents = 0): UsageCostReconciliation {
  const delta = finalCents - estimatedCents;
  return { estimatedCents, finalCents, deltaCents: delta, needsAdjustment: Math.abs(delta) > toleranceCents };
}

export interface ProviderCostReconciliation {
  estimatedCents: number;
  actualCents: number;
  varianceCents: number;
  variancePercent: number | null;
  status: 'RECONCILED' | 'DISPUTED';
}

/** Compares estimated provider cost with the provider's actual invoiced cost; large variances are flagged. */
export function reconcileProviderCost(estimatedCents: number, actualCents: number, disputeThresholdPercent = 10): ProviderCostReconciliation {
  const variance = actualCents - estimatedCents;
  const percent = estimatedCents > 0 ? Math.round((variance / estimatedCents) * 1000) / 10 : null;
  const disputed = percent === null ? actualCents > 0 : Math.abs(percent) > disputeThresholdPercent;
  return { estimatedCents, actualCents, varianceCents: variance, variancePercent: percent, status: disputed ? 'DISPUTED' : 'RECONCILED' };
}
