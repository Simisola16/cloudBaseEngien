import { PrismaClient } from '@prisma/client';
import { PERMISSIONS, PERMISSION_DESCRIPTIONS, ROLE_PERMISSIONS, hashPassword } from '@cloudbase/auth';
import { ProviderCode } from '@cloudbase/shared';
import type { PlanEntitlements, OverageRates, ProviderPlanMapping } from '@cloudbase/shared';

/**
 * Idempotent seed: RBAC catalogue, retail plans, products, provider definitions and settings.
 * It never creates credentials, customers, subscriptions or infrastructure. Providers start as
 * UNCONFIGURED/disabled until an administrator supplies credentials and verifies the connection.
 */
const prisma = new PrismaClient();

const ROLE_NAMES: Record<string, string> = {
  CUSTOMER: 'Customer',
  ORGANIZATION_OWNER: 'Organization Owner',
  ORGANIZATION_ADMIN: 'Organization Admin',
  DEVELOPER: 'Developer',
  BILLING_MANAGER: 'Billing Manager',
  SUPPORT_AGENT: 'Support Agent',
  PLATFORM_ADMIN: 'Platform Admin',
  SUPER_ADMIN: 'Super Admin',
};

async function seedRbac(): Promise<void> {
  for (const code of PERMISSIONS) {
    await prisma.permission.upsert({
      where: { code },
      update: { description: PERMISSION_DESCRIPTIONS[code] },
      create: { code, description: PERMISSION_DESCRIPTIONS[code] },
    });
  }
  for (const [roleCode, permissions] of Object.entries(ROLE_PERMISSIONS)) {
    const role = await prisma.role.upsert({
      where: { code: roleCode as never },
      update: { name: ROLE_NAMES[roleCode] },
      create: { code: roleCode as never, name: ROLE_NAMES[roleCode] },
    });
    const permissionRows = await prisma.permission.findMany({ where: { code: { in: [...permissions] } } });
    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });
    await prisma.rolePermission.createMany({
      data: permissionRows.map((p) => ({ roleId: role.id, permissionId: p.id })),
      skipDuplicates: true,
    });
  }
}

interface PlanSeed {
  code: string;
  name: string;
  description: string;
  monthlyPriceCents: number | null;
  dailyPriceCents?: number | null;
  weeklyPriceCents?: number | null;
  isCustomPricing: boolean;
  isPublic?: boolean;
  sortOrder: number;
  entitlements: PlanEntitlements;
  overageRates: OverageRates;
  providerMappings: ProviderPlanMapping[];
}

/**
 * Provider mappings are ADMIN-EDITABLE defaults, not fixed promises. Tier identifiers are
 * the provider-native names and costs are rough planning estimates used only for margin
 * reporting; actual provider costs are recorded from usage/reconciliation.
 */
const PLAN_SEEDS: PlanSeed[] = [
  {
    code: 'starter',
    name: 'Starter',
    description: 'For solo developers, side projects, and lightweight production apps on Database Orbit Cloud (USA).',
    monthlyPriceCents: 1500,
    isCustomPricing: false,
    sortOrder: 1,
    entitlements: {
      maxDatabaseInstances: 1,
      includedStorageGb: 15,
      includedTransferGb: 500,
      features: [
        '1 managed database (PostgreSQL 16, MySQL 8.0 or MongoDB 7)',
        '1 vCPU · 1 GB dedicated RAM allocation',
        '15 GB SSD storage · 500 GB transfer (500 Mbps USA node)',
        'Automated bi-weekly snapshots & on-demand backups',
        'Live CPU/RAM telemetry & instant USD PDF invoices',
      ],
      backups: 'DAILY_WHERE_SUPPORTED',
      monitoring: 'BASIC',
      support: 'COMMUNITY',
      teamCollaboration: false,
      highAvailabilityOptions: false,
    },
    overageRates: { storagePerGbCents: 25, transferPerGbCents: 5, extraInstanceCents: 1200 },
    providerMappings: [
      { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'starter', estimatedMonthlyCostCents: 250, storageGb: 15 },
      { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'starter', estimatedMonthlyCostCents: 250, storageGb: 15 },
      { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'starter', estimatedMonthlyCostCents: 250, storageGb: 15 },
    ],
  },
  {
    code: 'growth',
    name: 'Growth',
    description: 'For startups and growing apps running multiple production databases with team access.',
    monthlyPriceCents: 3900,
    isCustomPricing: false,
    sortOrder: 2,
    entitlements: {
      maxDatabaseInstances: 3,
      includedStorageGb: 50,
      includedTransferGb: 1536,
      features: [
        'Up to 3 managed databases (PostgreSQL, MySQL or MongoDB)',
        '2 vCPU · 2 GB dedicated RAM per database',
        '50 GB SSD storage · 1.5 TB transfer (500 Mbps USA node)',
        'Automated backups & 1-click point-in-time restore',
        'Advanced monitoring, team collaboration & priority email support',
      ],
      backups: 'AUTOMATED',
      monitoring: 'ADVANCED',
      support: 'PRIORITY_EMAIL',
      teamCollaboration: true,
      highAvailabilityOptions: false,
    },
    overageRates: { storagePerGbCents: 20, transferPerGbCents: 4, extraInstanceCents: 1200 },
    providerMappings: [
      { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'growth', estimatedMonthlyCostCents: 750, storageGb: 50 },
      { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'growth', estimatedMonthlyCostCents: 750, storageGb: 50 },
      { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'growth', estimatedMonthlyCostCents: 750, storageGb: 50 },
    ],
  },
  {
    code: 'professional',
    name: 'Professional',
    description: 'For scaling SaaS products needing higher compute, generous SSD storage, and priority engineering support.',
    monthlyPriceCents: 8900,
    isCustomPricing: false,
    sortOrder: 3,
    entitlements: {
      maxDatabaseInstances: 6,
      includedStorageGb: 120,
      includedTransferGb: 3072,
      features: [
        'Up to 6 managed databases (PostgreSQL, MySQL or MongoDB)',
        '4 vCPU · 4 GB dedicated RAM per database',
        '120 GB SSD storage · 3 TB transfer (500 Mbps USA node)',
        'Advanced backup retention & rapid restore workflows',
        'Scoped DB users, RBAC team governance & priority technical support',
      ],
      backups: 'ADVANCED',
      monitoring: 'ADVANCED',
      support: 'PRIORITY_TECHNICAL',
      teamCollaboration: true,
      highAvailabilityOptions: true,
    },
    overageRates: { storagePerGbCents: 18, transferPerGbCents: 3, extraInstanceCents: 1500 },
    providerMappings: [
      { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'professional', estimatedMonthlyCostCents: 1800, storageGb: 120 },
      { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'professional', estimatedMonthlyCostCents: 1800, storageGb: 120 },
      { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'professional', estimatedMonthlyCostCents: 1800, storageGb: 120 },
    ],
  },
  {
    code: 'business',
    name: 'Business',
    description: 'For high-throughput production teams requiring heavy memory allocation and dedicated support.',
    monthlyPriceCents: 17900,
    isCustomPricing: false,
    sortOrder: 4,
    entitlements: {
      maxDatabaseInstances: 12,
      includedStorageGb: 250,
      includedTransferGb: 5120,
      features: [
        'Up to 12 managed databases (PostgreSQL, MySQL or MongoDB)',
        '6 vCPU · 8 GB dedicated RAM per database',
        '250 GB SSD storage · 5 TB transfer (500 Mbps USA node)',
        'Enhanced backup policies & priority disaster recovery',
        'Dedicated support channel, audit logs & custom deployment options',
      ],
      backups: 'ENHANCED',
      monitoring: 'ADVANCED',
      support: 'DEDICATED_CHANNEL',
      teamCollaboration: true,
      highAvailabilityOptions: true,
    },
    overageRates: { storagePerGbCents: 15, transferPerGbCents: 2, extraInstanceCents: 1500 },
    providerMappings: [
      { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'business', estimatedMonthlyCostCents: 3600, storageGb: 250 },
      { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'business', estimatedMonthlyCostCents: 3600, storageGb: 250 },
      { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'business', estimatedMonthlyCostCents: 3600, storageGb: 250 },
    ],
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    description: 'Dedicated USA server nodes (16+ CPU cores, 32+ GB RAM, 400+ GB SSD, unmetered bandwidth) and custom agreements.',
    monthlyPriceCents: null,
    isCustomPricing: true,
    sortOrder: 5,
    entitlements: {
      maxDatabaseInstances: null,
      includedStorageGb: null,
      includedTransferGb: null,
      features: [
        'Dedicated USA compute node (16+ vCPU, 32+ GB RAM, 400+ GB SSD)',
        'Dedicated IPv4 & 500 Mbps unmetered network throughput',
        'Custom resource allocation & isolated deployment architecture',
        'Custom backup schedule, SLA & enterprise security reviews',
        'Direct account management & custom USD billing terms',
      ],
      backups: 'CUSTOM',
      monitoring: 'CUSTOM',
      support: 'ENTERPRISE',
      teamCollaboration: true,
      highAvailabilityOptions: true,
    },
    overageRates: { storagePerGbCents: 0, transferPerGbCents: 0, extraInstanceCents: 0 },
    providerMappings: [
      { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'business', estimatedMonthlyCostCents: 5500, storageGb: 400 },
      { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'business', estimatedMonthlyCostCents: 5500, storageGb: 400 },
      { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'business', estimatedMonthlyCostCents: 5500, storageGb: 400 },
    ],
  },
  {
    code: 'custom-assigned',
    name: 'Custom Plan',
    description: 'Tailored USD infrastructure plan assigned directly by Database Orbit administration.',
    monthlyPriceCents: null,
    isCustomPricing: true,
    isPublic: false,
    sortOrder: 6,
    entitlements: {
      maxDatabaseInstances: null,
      includedStorageGb: null,
      includedTransferGb: null,
      features: [
        'Custom admin-negotiated USD pricing',
        'Dedicated Database Orbit Cloud instances (USA)',
        'PostgreSQL 16, MySQL 8.0 & MongoDB 7 support',
        'Automated backups & live resource telemetry',
        'Priority engineering support & PDF invoicing',
      ],
      backups: 'CUSTOM',
      monitoring: 'CUSTOM',
      support: 'ENTERPRISE',
      teamCollaboration: true,
      highAvailabilityOptions: true,
    },
    overageRates: { storagePerGbCents: 0, transferPerGbCents: 0, extraInstanceCents: 0 },
    providerMappings: [
      { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'professional', estimatedMonthlyCostCents: 1800, storageGb: 120 },
      { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'professional', estimatedMonthlyCostCents: 1800, storageGb: 120 },
      { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'professional', estimatedMonthlyCostCents: 1800, storageGb: 120 },
    ],
  },
  {
    code: 'daily-test',
    name: 'Daily',
    description: 'Flexible $1/day cloud database plan billed in USD.',
    monthlyPriceCents: 3000,
    dailyPriceCents: 100,
    isCustomPricing: false,
    isPublic: false,
    sortOrder: 10,
    entitlements: {
      maxDatabaseInstances: 1,
      includedStorageGb: 5,
      includedTransferGb: 50,
      features: [
        '1 database instance (0.5 vCPU · 512 MB RAM)',
        '5 GB SSD storage · 50 GB transfer',
        'Instant PDF invoice & email receipt',
        'Cancel or switch plans anytime',
      ],
      backups: 'DAILY_WHERE_SUPPORTED',
      monitoring: 'BASIC',
      support: 'COMMUNITY',
      teamCollaboration: false,
      highAvailabilityOptions: false,
    },
    overageRates: { storagePerGbCents: 25, transferPerGbCents: 5, extraInstanceCents: 1200 },
    providerMappings: [
      { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'daily-test', estimatedMonthlyCostCents: 150, storageGb: 5 },
      { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'daily-test', estimatedMonthlyCostCents: 150, storageGb: 5 },
      { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'daily-test', estimatedMonthlyCostCents: 150, storageGb: 5 },
    ],
  },
  {
    code: 'weekly-test',
    name: 'Weekly',
    description: 'Flexible $2/week cloud database plan billed in USD.',
    monthlyPriceCents: 800,
    weeklyPriceCents: 200,
    isCustomPricing: false,
    isPublic: false,
    sortOrder: 11,
    entitlements: {
      maxDatabaseInstances: 1,
      includedStorageGb: 10,
      includedTransferGb: 100,
      features: [
        '1 database instance (0.5 vCPU · 512 MB RAM)',
        '10 GB SSD storage · 100 GB transfer',
        'Instant PDF invoice & email receipt',
        'Cancel or switch plans anytime',
      ],
      backups: 'DAILY_WHERE_SUPPORTED',
      monitoring: 'BASIC',
      support: 'COMMUNITY',
      teamCollaboration: false,
      highAvailabilityOptions: false,
    },
    overageRates: { storagePerGbCents: 25, transferPerGbCents: 5, extraInstanceCents: 1200 },
    providerMappings: [
      { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'weekly-test', estimatedMonthlyCostCents: 200, storageGb: 10 },
      { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'weekly-test', estimatedMonthlyCostCents: 200, storageGb: 10 },
      { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'weekly-test', estimatedMonthlyCostCents: 200, storageGb: 10 },
    ],
  },
];

async function seedPlans(): Promise<void> {
  const [deletedSetting, vpsPricingSetting] = await Promise.all([
    prisma.systemSetting.findUnique({ where: { key: 'billing.deletedPlanCodes' } }),
    prisma.systemSetting.findUnique({ where: { key: 'billing.vps16x32PricingApplied' } }),
  ]);
  const deletedCodes = new Set<string>(
    Array.isArray(deletedSetting?.value) ? (deletedSetting!.value as unknown[]).map((v) => String(v)) : [],
  );
  const shouldApplyVpsPricing = vpsPricingSetting?.value !== true;
  const vpsCalibratedCodes = new Set(['starter', 'growth', 'professional', 'business', 'enterprise']);

  for (const plan of PLAN_SEEDS) {
    // Respect admin plan deletions across server restarts/deployments
    if (deletedCodes.has(plan.code)) continue;

    const data = {
      name: plan.name,
      description: plan.description,
      monthlyPriceCents: plan.monthlyPriceCents,
      dailyPriceCents: plan.dailyPriceCents ?? null,
      weeklyPriceCents: plan.weeklyPriceCents ?? null,
      isCustomPricing: plan.isCustomPricing,
      isPublic: plan.isPublic ?? true,
      sortOrder: plan.sortOrder,
      entitlements: plan.entitlements as never,
      overageRates: plan.overageRates as never,
      providerMappings: plan.providerMappings as never,
    };
    // Existing plans keep admin-edited pricing: only create when missing, apply one-time 16c/32GB VPS calibration, and normalize Orbit Cloud mappings.
    const existing = await prisma.subscriptionPlan.findUnique({ where: { code: plan.code } });
    if (!existing) {
      await prisma.subscriptionPlan.create({
        data: { code: plan.code, annualDiscountPercent: plan.isCustomPricing || plan.dailyPriceCents || plan.weeklyPriceCents ? 0 : 17, ...data },
      });
    } else if (shouldApplyVpsPricing && vpsCalibratedCodes.has(plan.code)) {
      await prisma.subscriptionPlan.update({
        where: { id: existing.id },
        data: {
          ...data,
          annualDiscountPercent: plan.isCustomPricing ? 0 : 17,
          // Reset cached external gateway plan IDs so new USD rates sync cleanly
          paypalDailyPlanId: null,
          paypalWeeklyPlanId: null,
          paypalMonthlyPlanId: null,
          paypalAnnualPlanId: null,
          flutterwaveMonthlyPlanId: null,
          flutterwaveAnnualPlanId: null,
        },
      });
    } else {
      const existingMappings = (existing.providerMappings as unknown as ProviderPlanMapping[]) ?? [];
      const hadLegacyCode = existingMappings.some((m) => m.providerCode === 'databasemart-vps');
      const normalized = existingMappings.map((m) =>
        m.providerCode === 'databasemart-vps' ? { ...m, providerCode: ProviderCode.ORBIT_CLOUD } : m,
      );
      const hasOrbitCloud = normalized.some((m) => m.providerCode === ProviderCode.ORBIT_CLOUD);
      const orbitDefaults = plan.providerMappings.filter((m) => m.providerCode === ProviderCode.ORBIT_CLOUD);
      const needsCopyRefresh = /auto-?pay/i.test(existing.name);
      if (needsCopyRefresh || hadLegacyCode || (!hasOrbitCloud && orbitDefaults.length > 0)) {
        await prisma.subscriptionPlan.update({
          where: { id: existing.id },
          data: {
            ...(needsCopyRefresh
              ? { name: plan.name, description: plan.description, entitlements: plan.entitlements as never }
              : {}),
            ...(hadLegacyCode || (!hasOrbitCloud && orbitDefaults.length > 0)
              ? {
                  providerMappings: (hasOrbitCloud ? normalized : [...orbitDefaults, ...normalized]) as never,
                }
              : {}),
          },
        });
      }
    }
  }

  if (shouldApplyVpsPricing) {
    await prisma.systemSetting.upsert({
      where: { key: 'billing.vps16x32PricingApplied' },
      update: { value: true as never },
      create: {
        key: 'billing.vps16x32PricingApplied',
        value: true as never,
        description: 'Marks one-time calibration of baseline plans for the 16-Core / 32 GB RAM / 400 GB SSD USA VPS.',
      },
    });
  }
}

const PRODUCT_SEEDS = [
  {
    code: 'database',
    name: 'Database Orbit Managed Databases',
    tagline: 'Managed PostgreSQL 16, MySQL 8.0 and MongoDB 7 databases on Database Orbit Cloud.',
    sortOrder: 1,
    providerCodes: ['orbit-cloud'],
    features: [
      ['Database provisioning', null],
      ['Database instance management', null],
      ['Database monitoring', 'supportsMetrics'],
      ['Connection management', null],
      ['Database user management', 'supportsDatabaseUsers'],
      ['Backups', 'supportsManualBackup'],
      ['Storage monitoring', 'supportsMetrics'],
      ['Resource management', null],
    ],
  },
  {
    code: 'mongodb',
    name: 'Database Orbit MongoDB',
    tagline: 'Managed MongoDB 7 deployments on dedicated Database Orbit Cloud nodes.',
    sortOrder: 2,
    providerCodes: ['orbit-cloud'],
    features: [
      ['Cluster provisioning', null],
      ['Cluster configuration', 'supportsUpdate'],
      ['Database user management', 'supportsDatabaseUsers'],
      ['Connection string retrieval', null],
      ['Cluster monitoring', 'supportsMetrics'],
      ['Backup management', 'supportsManualBackup'],
      ['Deployment management', null],
    ],
  },
  {
    code: 'postgresql',
    name: 'Database Orbit PostgreSQL',
    tagline: 'Managed PostgreSQL 16 and MySQL 8.0 on dedicated Database Orbit Cloud nodes.',
    sortOrder: 3,
    providerCodes: ['orbit-cloud'],
    features: [
      ['PostgreSQL & MySQL provisioning', null],
      ['Database access management', null],
      ['Connection details', null],
      ['Database monitoring', 'supportsMetrics'],
      ['Backup & restore management', 'supportsBackupRestore'],
      ['Project management', null],
    ],
  },
  {
    code: 'backend',
    name: 'Database Orbit Backend',
    tagline: 'Dedicated SQL & NoSQL database infrastructure built for modern APIs and applications.',
    sortOrder: 4,
    providerCodes: ['orbit-cloud'],
    features: [
      ['Dedicated database services', null],
      ['Scoped API keys & RBAC', null],
      ['Connection management', null],
      ['Live metrics & monitoring', 'supportsMetrics'],
      ['On-demand backups & restores', 'supportsBackupRestore'],
      ['Workspace management', null],
    ],
  },
  {
    code: 'storage',
    name: 'Database Orbit Storage',
    tagline: 'S3-compatible object storage with presigned access and usage metering.',
    sortOrder: 5,
    providerCodes: ['cloudflare-r2'],
    features: [
      ['Bucket creation', null],
      ['File uploads', null],
      ['File management', null],
      ['Storage monitoring', null],
      ['Access permissions', null],
      ['S3-compatible API access', null],
      ['Usage tracking', null],
    ],
  },
  {
    code: 'enterprise',
    name: 'Database Orbit Enterprise',
    tagline: 'Dedicated enterprise database infrastructure and custom resource allocations.',
    sortOrder: 6,
    providerCodes: ['orbit-cloud'],
    features: [
      ['Multiple isolated deployments', null],
      ['Organization management', null],
      ['Advanced permissions', null],
      ['Dedicated infrastructure options', null],
      ['Custom deployment architecture', null],
      ['Enterprise support', null],
      ['Custom service agreements', null],
    ],
  },
] as const;

async function seedProducts(): Promise<void> {
  for (const p of PRODUCT_SEEDS) {
    const product = await prisma.product.upsert({
      where: { code: p.code },
      update: { name: p.name, tagline: p.tagline, sortOrder: p.sortOrder, providerCodes: [...p.providerCodes] },
      create: { code: p.code, name: p.name, tagline: p.tagline, sortOrder: p.sortOrder, providerCodes: [...p.providerCodes] },
    });
    await prisma.productFeature.deleteMany({ where: { productId: product.id } });
    await prisma.productFeature.createMany({
      data: p.features.map(([label, requiredCapability], i) => ({
        productId: product.id,
        label,
        requiredCapability: requiredCapability ?? null,
        sortOrder: i,
      })),
    });
  }
}

interface ProviderSeed {
  code: string;
  name: string;
  kind: 'DATABASE' | 'OBJECT_STORAGE';
  supportedProducts: string[];
  regions: Array<[string, string, string]>; // cloudbase code, display, provider region code
  capabilities: Record<string, [boolean, string?]>;
}

const PROVIDER_SEEDS: ProviderSeed[] = [
  {
    code: ProviderCode.ORBIT_CLOUD,
    name: 'Database Orbit Cloud',
    kind: 'DATABASE',
    supportedProducts: ['database', 'mongodb', 'postgresql', 'backend', 'enterprise'],
    regions: [
      ['us-central', 'US Central (Dallas, TX)', 'us-central'],
      ['us-east', 'US East (New York)', 'us-east'],
      ['us-west', 'US West (Los Angeles)', 'us-west'],
      ['eu-west', 'EU West (London)', 'eu-west'],
    ],
    capabilities: {
      supportsCreate: [true, 'Provisions isolated PostgreSQL 16, MySQL 8.0, and MongoDB 7 instances on Database Orbit Cloud.'],
      supportsDelete: [true],
      supportsUpdate: [true, 'Live CPU and memory quota resizing.'],
      supportsMetrics: [true, 'Live CPU, memory, active process, and disk telemetry.'],
      supportsManualBackup: [true, 'On-demand compressed pg_dump / mysqldump / mongodump archives.'],
      supportsBackupRestore: [true, 'In-place restore from compressed snapshots.'],
      supportsPointInTimeRecovery: [false, 'On-demand and scheduled snapshots are supported.'],
      supportsDatabaseUsers: [true, 'Full database user creation and deletion across PostgreSQL, MySQL, and MongoDB.'],
      supportsNetworkAccessRules: [false, 'Managed at the infrastructure firewall level.'],
      supportsCredentialRotation: [true, 'Live password rotation inside the database engine.'],
    },
  },
  {
    code: ProviderCode.MONGODB_ATLAS,
    name: 'MongoDB Atlas',
    kind: 'DATABASE',
    supportedProducts: ['database', 'mongodb', 'enterprise'],
    regions: [
      ['us-east', 'US East (N. Virginia)', 'US_EAST_1'],
      ['us-west', 'US West (Oregon)', 'US_WEST_2'],
      ['eu-west', 'EU West (Ireland)', 'EU_WEST_1'],
      ['eu-central', 'EU Central (Frankfurt)', 'EU_CENTRAL_1'],
      ['ap-southeast', 'Asia Pacific (Singapore)', 'AP_SOUTHEAST_1'],
    ],
    capabilities: {
      supportsCreate: [true],
      supportsDelete: [true],
      supportsUpdate: [true],
      supportsMetrics: [true, 'Process-level measurements via the Atlas Administration API.'],
      supportsManualBackup: [true, 'Cloud backup snapshots require a dedicated tier (M10+).'],
      supportsBackupRestore: [true, 'Restore uses Atlas cloud backup snapshots on dedicated tiers.'],
      supportsPointInTimeRecovery: [false, 'Continuous cloud backup is not enabled by Database Orbit by default.'],
      supportsDatabaseUsers: [true],
      supportsNetworkAccessRules: [true],
      supportsCredentialRotation: [true],
    },
  },
  {
    code: ProviderCode.SUPABASE,
    name: 'Supabase',
    kind: 'DATABASE',
    supportedProducts: ['database', 'postgresql', 'backend', 'enterprise'],
    regions: [
      ['us-east', 'US East (N. Virginia)', 'us-east-1'],
      ['us-west', 'US West (N. California)', 'us-west-1'],
      ['eu-west', 'EU West (Ireland)', 'eu-west-1'],
      ['eu-central', 'EU Central (Frankfurt)', 'eu-central-1'],
      ['ap-southeast', 'Asia Pacific (Singapore)', 'ap-southeast-1'],
    ],
    capabilities: {
      supportsCreate: [true, 'Creates a Supabase project; the PostgreSQL database is part of the platform project.'],
      supportsDelete: [true],
      supportsUpdate: [false, 'Project compute changes are applied through the Supabase dashboard.'],
      supportsMetrics: [true, 'Supported usage/health information only.'],
      supportsManualBackup: [false, 'Backups are provider-managed; on-demand backups are not exposed through the Management API.'],
      supportsBackupRestore: [false, 'Restores are performed by the provider.'],
      supportsPointInTimeRecovery: [false, 'Available only on eligible Supabase plans and managed by Supabase.'],
      supportsDatabaseUsers: [false, 'Database access is managed per project, not as standalone database users.'],
      supportsNetworkAccessRules: [false],
      supportsCredentialRotation: [false],
      supportsAuthIntegration: [true],
      supportsRealtime: [true],
      supportsObjectStorage: [true],
    },
  },
  {
    code: ProviderCode.AWS_RDS,
    name: 'Amazon RDS',
    kind: 'DATABASE',
    supportedProducts: ['database', 'postgresql', 'enterprise'],
    regions: [
      ['us-east', 'US East (N. Virginia)', 'us-east-1'],
      ['us-west', 'US West (Oregon)', 'us-west-2'],
      ['eu-west', 'EU West (Ireland)', 'eu-west-1'],
      ['eu-central', 'EU Central (Frankfurt)', 'eu-central-1'],
      ['ap-southeast', 'Asia Pacific (Singapore)', 'ap-southeast-1'],
    ],
    capabilities: {
      supportsCreate: [true, 'PostgreSQL and MySQL engines.'],
      supportsDelete: [true],
      supportsUpdate: [true],
      supportsMetrics: [true, 'Via Amazon CloudWatch.'],
      supportsManualBackup: [true, 'DB snapshots.'],
      supportsBackupRestore: [true, 'Restores to a new DB instance from a snapshot.'],
      supportsPointInTimeRecovery: [true, 'Available when automated backups are enabled.'],
      supportsDatabaseUsers: [false, 'Database-level users are managed inside the engine, not through the RDS API.'],
      supportsNetworkAccessRules: [false, 'Network access is controlled by VPC security groups configured by the administrator.'],
      supportsCredentialRotation: [true, 'Master user password rotation.'],
    },
  },
  {
    code: ProviderCode.CLOUDFLARE_R2,
    name: 'Cloudflare R2',
    kind: 'OBJECT_STORAGE',
    supportedProducts: ['storage', 'enterprise'],
    regions: [
      ['auto', 'Automatic', 'auto'],
      ['wnam', 'Western North America', 'wnam'],
      ['enam', 'Eastern North America', 'enam'],
      ['weur', 'Western Europe', 'weur'],
      ['eeur', 'Eastern Europe', 'eeur'],
      ['apac', 'Asia-Pacific', 'apac'],
    ],
    capabilities: {
      supportsCreate: [true, 'Bucket creation.'],
      supportsDelete: [true],
      supportsMetrics: [true, 'Computed from object listings; account-level analytics require additional API access.'],
      supportsObjectStorage: [true],
    },
  },
];

async function seedProviders(): Promise<void> {
  // Migrate any legacy databasemart-vps row to white-labeled orbit-cloud cleanly
  const legacyVps = await prisma.provider.findUnique({ where: { code: 'databasemart-vps' } });
  const existingOrbit = await prisma.provider.findUnique({ where: { code: ProviderCode.ORBIT_CLOUD } });
  if (legacyVps && !existingOrbit) {
    await prisma.provider.update({
      where: { id: legacyVps.id },
      data: { code: ProviderCode.ORBIT_CLOUD, name: 'Database Orbit Cloud', isEnabled: true },
    });
  } else if (legacyVps && existingOrbit) {
    const instCount = await prisma.databaseInstance.count({ where: { providerId: legacyVps.id } });
    if (instCount === 0) {
      await prisma.providerCredential.deleteMany({ where: { providerId: legacyVps.id } });
      await prisma.providerRegion.deleteMany({ where: { providerId: legacyVps.id } });
      await prisma.providerCapability.deleteMany({ where: { providerId: legacyVps.id } });
      await prisma.provider.delete({ where: { id: legacyVps.id } });
    } else {
      await prisma.provider.update({ where: { id: legacyVps.id }, data: { isEnabled: false } });
    }
  }

  for (const p of PROVIDER_SEEDS) {
    const isPrimary = p.code === ProviderCode.ORBIT_CLOUD;
    const provider = await prisma.provider.upsert({
      where: { code: p.code },
      // Never touch healthStatus / credentials of an existing provider.
      // Enable Database Orbit Cloud as the primary provider; keep unconfigured third-party providers disabled.
      update: { name: p.name, kind: p.kind, supportedProducts: p.supportedProducts },
      create: {
        code: p.code,
        name: p.name,
        kind: p.kind,
        supportedProducts: p.supportedProducts,
        isEnabled: isPrimary,
        healthStatus: 'UNCONFIGURED',
      },
    });
    if (isPrimary && !provider.isEnabled) {
      await prisma.provider.update({ where: { id: provider.id }, data: { isEnabled: true } });
    } else if (!isPrimary && provider.isEnabled) {
      const hasCreds = await prisma.providerCredential.count({ where: { providerId: provider.id, isActive: true } });
      if (hasCreds === 0) {
        await prisma.provider.update({ where: { id: provider.id }, data: { isEnabled: false } });
      }
    }
    for (const [code, displayName, providerRegionCode] of p.regions) {
      await prisma.providerRegion.upsert({
        where: { providerId_code: { providerId: provider.id, code } },
        update: { displayName, providerRegionCode },
        create: { providerId: provider.id, code, displayName, providerRegionCode },
      });
    }
    for (const [key, [supported, notes]] of Object.entries(p.capabilities)) {
      await prisma.providerCapability.upsert({
        where: { providerId_key: { providerId: provider.id, key } },
        update: { supported, notes: notes ?? null },
        create: { providerId: provider.id, key, supported, notes: notes ?? null },
      });
    }
  }
}

async function seedSettings(): Promise<void> {
  const defaults: Array<[string, unknown, string]> = [
    ['billing.annualDiscountPercentDefault', 17, 'Default annual billing discount for new plans (percent).'],
    ['billing.paymentRetryMaxAttempts', 4, 'Maximum automatic payment retry attempts before suspension.'],
    ['billing.currency', 'USD', 'All Database Orbit pricing is in USD.'],
    ['provisioning.jobTimeoutMinutes', 45, 'Maximum time a provisioning job may wait for provider confirmation.'],
    ['provisioning.maxAttempts', 5, 'Maximum attempts for transient provider failures.'],
    ['usage.defaultBudgetAlertThresholdPercent', 80, 'Default budget alert threshold.'],
  ];
  for (const [key, value, description] of defaults) {
    await prisma.systemSetting.upsert({
      where: { key },
      update: {},
      create: { key, value: value as never, description },
    });
  }
}

async function ensureOrganizationForUser(
  userId: string,
  name: string,
  slug: string,
  isPersonal: boolean,
): Promise<void> {
  const existing = await prisma.organization.findUnique({ where: { slug } });
  if (existing) return;
  await prisma.organization.create({
    data: {
      name,
      slug,
      ownerId: userId,
      isPersonal,
      status: 'ACTIVE',
      members: {
        create: {
          userId,
          role: 'ORGANIZATION_OWNER',
        },
      },
    },
  });
}

async function seedSuperAdmin(): Promise<void> {
  const email = process.env.SEED_SUPER_ADMIN_EMAIL;
  const password = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (!email || !password) {
    console.log('SEED_SUPER_ADMIN_EMAIL/PASSWORD not set: skipping super admin bootstrap.');
    return;
  }
  const existingAdminCount = await prisma.user.count({ where: { role: 'SUPER_ADMIN', deletedAt: null } });
  if (process.env.APP_ENV === 'production' && existingAdminCount > 0) {
    console.log('Super admin already exists in production: skipping env bootstrap.');
    return;
  }
  const passwordHash = await hashPassword(password);
  const admin = await prisma.user.upsert({
    where: { email: email.toLowerCase() },
    update: {},
    create: {
      email: email.toLowerCase(),
      name: 'Platform Super Admin',
      passwordHash,
      role: 'SUPER_ADMIN',
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
    },
  });
  await ensureOrganizationForUser(admin.id, 'Cloudbase Operations', 'cloudbase-operations', true);
  console.log(`Super admin ensured for ${email.toLowerCase()}`);

  if (process.env.APP_ENV === 'production') {
    return;
  }

  const clientEmail = process.env.SEED_DEV_CLIENT_EMAIL;
  const clientPassword = process.env.SEED_DEV_CLIENT_PASSWORD;
  if (clientEmail && clientPassword) {
    const clientHash = await hashPassword(clientPassword);
    const client = await prisma.user.upsert({
      where: { email: clientEmail.toLowerCase() },
      update: {},
      create: {
        email: clientEmail.toLowerCase(),
        name: 'Cloudbase Client',
        passwordHash: clientHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
      },
    });
    await ensureOrganizationForUser(client.id, 'Personal Workspace', 'personal-workspace', true);
    await ensureOrganizationForUser(client.id, 'Engineering Workspace', 'engineering-workspace', false);
    console.log(`Dev client ensured for ${clientEmail.toLowerCase()}`);
  }
}

async function seedVpsPlans(): Promise<void> {
  const [deletedSetting, appliedSetting] = await Promise.all([
    prisma.systemSetting.findUnique({ where: { key: 'vps.deletedPlanCodes' } }),
    prisma.systemSetting.findUnique({ where: { key: 'vps.custom5TierPricingApplied' } }),
  ]);
  const deletedCodes = new Set<string>(
    Array.isArray(deletedSetting?.value) ? (deletedSetting!.value as unknown[]).map((v) => String(v)) : [],
  );
  const shouldApplyCustom5 = appliedSetting?.value !== true;

  const VPS_PLAN_SEEDS = [
    {
      code: 'vps-core-4',
      name: 'Cloud Core 4',
      description: '4 CPU Cores, 8 GB RAM, 80 GB SSD, and 200 Mbps dedicated connectivity for Linux or Windows.',
      vultrPlanId: 'vc2-4c-8gb',
      vcpu: 4,
      ramMb: 8192,
      diskGb: 80,
      bandwidthGb: 200,
      monthlyPriceCents: 2200,
      windowsMonthlyPriceCents: 2200,
      estimatedCostCents: 1200,
      estimatedWindowsCostCents: 1200,
      highlights: [
        '4 CPU Cores · 8 GB RAM · 80 GB SSD',
        '200 Mbps Unmetered Network · Dedicated IPv4',
        'Full Linux SSH or Windows RDP Administrator access',
        'Self-service Start, Stop, Reboot & OS Reinstall',
      ],
      sortOrder: 1,
    },
    {
      code: 'vps-core-14',
      name: 'Cloud Core 14',
      description: '14 CPU Cores, 14 GB RAM, 1,200 GB SSD, and 300 Mbps speed for demanding workloads.',
      vultrPlanId: 'vc2-6c-16gb',
      vcpu: 14,
      ramMb: 14336,
      diskGb: 1200,
      bandwidthGb: 300,
      monthlyPriceCents: 6000,
      windowsMonthlyPriceCents: 6000,
      estimatedCostCents: 3800,
      estimatedWindowsCostCents: 3800,
      highlights: [
        '14 CPU Cores · 14 GB RAM · 1,200 GB SSD',
        '300 Mbps Unmetered Network · Dedicated IPv4',
        'Full Linux SSH or Windows RDP Administrator access',
        'Self-service Start, Stop, Reboot & OS Reinstall',
      ],
      sortOrder: 2,
    },
    {
      code: 'vps-core-16',
      name: 'Cloud Core 16',
      description: '16 CPU Cores, 40 GB RAM, 1,200 GB SSD, and 500 Mbps speed for production apps and remote teams.',
      vultrPlanId: 'vc2-8c-32gb',
      vcpu: 16,
      ramMb: 40960,
      diskGb: 1200,
      bandwidthGb: 500,
      monthlyPriceCents: 7200,
      windowsMonthlyPriceCents: 7200,
      estimatedCostCents: 4600,
      estimatedWindowsCostCents: 4600,
      highlights: [
        '16 CPU Cores · 40 GB RAM · 1,200 GB SSD',
        '500 Mbps Unmetered Network · Dedicated IPv4',
        'Full Linux SSH or Windows RDP Administrator access',
        'Instant PDF invoicing & automated monthly billing',
      ],
      sortOrder: 3,
    },
    {
      code: 'vps-pro-16',
      name: 'Cloud Pro 16',
      description: '16 CPU Cores, 60 GB RAM, 1,800 GB SSD, and 750 Mbps high-throughput compute.',
      vultrPlanId: 'vc2-16c-64gb',
      vcpu: 16,
      ramMb: 61440,
      diskGb: 1800,
      bandwidthGb: 750,
      monthlyPriceCents: 8000,
      windowsMonthlyPriceCents: 8000,
      estimatedCostCents: 5200,
      estimatedWindowsCostCents: 5200,
      highlights: [
        '16 CPU Cores · 60 GB RAM · 1,800 GB SSD',
        '750 Mbps Unmetered Network · Dedicated IPv4',
        'Full Linux SSH or Windows RDP Administrator access',
        'Priority support & full lifecycle power controls',
      ],
      sortOrder: 4,
    },
    {
      code: 'vps-ultra-16',
      name: 'Cloud Ultra 16',
      description: 'Flagship 16 CPU Cores, 64 GB RAM, 1,800 GB SSD, and 900 Mbps enterprise cloud server.',
      vultrPlanId: 'vc2-16c-64gb',
      vcpu: 16,
      ramMb: 65536,
      diskGb: 1800,
      bandwidthGb: 900,
      monthlyPriceCents: 8700,
      windowsMonthlyPriceCents: 8700,
      estimatedCostCents: 5800,
      estimatedWindowsCostCents: 5800,
      highlights: [
        '16 CPU Cores · 64 GB RAM · 1,800 GB SSD',
        '900 Mbps Unmetered Network · Dedicated IPv4',
        'Full Linux SSH or Windows RDP Administrator access',
        'Priority engineering support & automated monthly billing',
      ],
      sortOrder: 5,
    },
  ];

  // One-time cleanup of previous 6 baseline plans so only the owner's exact 5 tiers display
  if (shouldApplyCustom5) {
    const legacyCodes = ['vps-nano', 'vps-starter', 'vps-standard', 'vps-pro', 'vps-business', 'vps-ultra'];
    for (const oldCode of legacyCodes) {
      const oldPlan = await prisma.vpsPlan.findUnique({ where: { code: oldCode } });
      if (!oldPlan) continue;
      const inUse = await prisma.vpsInstance.count({ where: { planId: oldPlan.id } });
      if (inUse === 0) {
        await prisma.vpsPlan.delete({ where: { id: oldPlan.id } });
      } else {
        await prisma.vpsPlan.update({ where: { id: oldPlan.id }, data: { isActive: false, isPublic: false } });
      }
    }
  }

  for (const plan of VPS_PLAN_SEEDS) {
    if (deletedCodes.has(plan.code)) continue;
    const existing = await prisma.vpsPlan.findUnique({ where: { code: plan.code } });
    if (!existing) {
      await prisma.vpsPlan.create({
        data: {
          ...plan,
          isActive: true,
          isPublic: true,
        },
      });
    } else if (shouldApplyCustom5) {
      await prisma.vpsPlan.update({
        where: { id: existing.id },
        data: { ...plan, isActive: true, isPublic: true },
      });
    }
  }

  if (shouldApplyCustom5) {
    await prisma.systemSetting.upsert({
      where: { key: 'vps.custom5TierPricingApplied' },
      update: { value: true as never },
      create: {
        key: 'vps.custom5TierPricingApplied',
        value: true as never,
        description: 'Marks one-time migration to the owner 5-tier VPS pricing ($22 / $60 / $72 / $80 / $87).',
      },
    });
  }
}

async function main(): Promise<void> {
  await seedRbac();
  await seedPlans();
  await seedVpsPlans();
  await seedProducts();
  await seedProviders();
  await seedSettings();
  await seedSuperAdmin();
  console.log('Cloudbase seed complete.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
