import { z } from 'zod';

/**
 * Plan entitlements. Stored as JSON on SubscriptionPlan so administrators can
 * edit them without a deployment. Retail plans are NOT tied to a fixed provider
 * cluster size — see ProviderPlanMapping.
 */
export const planEntitlementsSchema = z.object({
  maxDatabaseInstances: z.number().int().nonnegative().nullable(), // null = custom / unlimited
  includedStorageGb: z.number().nonnegative().nullable(),
  includedTransferGb: z.number().nonnegative().nullable(),
  features: z.array(z.string()),
  backups: z.enum(['DAILY_WHERE_SUPPORTED', 'AUTOMATED', 'ADVANCED', 'ENHANCED', 'CUSTOM']),
  monitoring: z.enum(['BASIC', 'ADVANCED', 'CUSTOM']),
  support: z.enum(['COMMUNITY', 'PRIORITY_EMAIL', 'PRIORITY_TECHNICAL', 'DEDICATED_CHANNEL', 'ENTERPRISE']),
  teamCollaboration: z.boolean(),
  highAvailabilityOptions: z.boolean(),
});
export type PlanEntitlements = z.infer<typeof planEntitlementsSchema>;

/** Overage rates in integer USD cents per unit. */
export const overageRatesSchema = z.object({
  storagePerGbCents: z.number().int().nonnegative(),
  transferPerGbCents: z.number().int().nonnegative(),
  extraInstanceCents: z.number().int().nonnegative(),
});
export type OverageRates = z.infer<typeof overageRatesSchema>;

/**
 * Per-provider resource mapping for a plan. This is the only place a plan is
 * tied to a concrete provider tier, and it is editable by administrators.
 */
export const providerPlanMappingSchema = z.object({
  providerCode: z.string(),
  engine: z.enum(['MONGODB', 'POSTGRESQL', 'MYSQL']).optional(),
  /** Provider-native tier identifier, e.g. an Atlas instance size or an RDS instance class. */
  providerTier: z.string(),
  /** Estimated monthly provider cost in USD cents, used for margin reporting only. */
  estimatedMonthlyCostCents: z.number().int().nonnegative(),
  /** Storage allocated at the provider, in GB. */
  storageGb: z.number().int().positive().optional(),
});
export type ProviderPlanMapping = z.infer<typeof providerPlanMappingSchema>;

export const planInputSchema = z.object({
  code: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  name: z.string().min(2).max(60),
  description: z.string().max(400).optional(),
  monthlyPriceCents: z.number().int().nonnegative().nullable(),
  dailyPriceCents: z.number().int().nonnegative().nullable().optional(),
  weeklyPriceCents: z.number().int().nonnegative().nullable().optional(),
  annualDiscountPercent: z.number().min(0).max(60),
  isCustomPricing: z.boolean().default(false),
  isActive: z.boolean().default(true),
  isPublic: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
  entitlements: planEntitlementsSchema,
  overageRates: overageRatesSchema,
  providerMappings: z.array(providerPlanMappingSchema).default([]),
});
export type PlanInput = z.infer<typeof planInputSchema>;

export function annualPriceCents(monthlyPriceCents: number, annualDiscountPercent: number): number {
  const full = monthlyPriceCents * 12;
  return Math.round(full * (1 - annualDiscountPercent / 100));
}
