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
    description: 'For individual developers and small projects.',
    monthlyPriceCents: 2900,
    isCustomPricing: false,
    sortOrder: 1,
    entitlements: {
      maxDatabaseInstances: 1,
      includedStorageGb: 10,
      includedTransferGb: 100,
      features: ['1 database instance', '10 GB included storage', '100 GB included transfer', 'Basic monitoring', 'Community support'],
      backups: 'DAILY_WHERE_SUPPORTED',
      monitoring: 'BASIC',
      support: 'COMMUNITY',
      teamCollaboration: false,
      highAvailabilityOptions: false,
    },
    overageRates: { storagePerGbCents: 30, transferPerGbCents: 9, extraInstanceCents: 1500 },
    providerMappings: [
      { providerCode: 'databasemart-vps', engine: 'POSTGRESQL', providerTier: 'starter', estimatedMonthlyCostCents: 600, storageGb: 10 },
      { providerCode: 'databasemart-vps', engine: 'MYSQL', providerTier: 'starter', estimatedMonthlyCostCents: 600, storageGb: 10 },
      { providerCode: 'databasemart-vps', engine: 'MONGODB', providerTier: 'starter', estimatedMonthlyCostCents: 600, storageGb: 10 },
      { providerCode: 'mongodb-atlas', engine: 'MONGODB', providerTier: 'M10', estimatedMonthlyCostCents: 5700, storageGb: 10 },
      { providerCode: 'supabase', engine: 'POSTGRESQL', providerTier: 'micro', estimatedMonthlyCostCents: 1000, storageGb: 8 },
      { providerCode: 'aws-rds', engine: 'POSTGRESQL', providerTier: 'db.t4g.micro', estimatedMonthlyCostCents: 1300, storageGb: 20 },
    ],
  },
  {
    code: 'growth',
    name: 'Growth',
    description: 'For teams running production workloads.',
    monthlyPriceCents: 9900,
    isCustomPricing: false,
    sortOrder: 2,
    entitlements: {
      maxDatabaseInstances: 3,
      includedStorageGb: 50,
      includedTransferGb: 500,
      features: ['Up to 3 database instances', '50 GB included storage', '500 GB included transfer', 'Automated backups', 'Advanced monitoring', 'Scaling options', 'Team collaboration', 'Priority email support'],
      backups: 'AUTOMATED',
      monitoring: 'ADVANCED',
      support: 'PRIORITY_EMAIL',
      teamCollaboration: true,
      highAvailabilityOptions: false,
    },
    overageRates: { storagePerGbCents: 25, transferPerGbCents: 8, extraInstanceCents: 1500 },
    providerMappings: [
      { providerCode: 'databasemart-vps', engine: 'POSTGRESQL', providerTier: 'growth', estimatedMonthlyCostCents: 1500, storageGb: 50 },
      { providerCode: 'databasemart-vps', engine: 'MYSQL', providerTier: 'growth', estimatedMonthlyCostCents: 1500, storageGb: 50 },
      { providerCode: 'databasemart-vps', engine: 'MONGODB', providerTier: 'growth', estimatedMonthlyCostCents: 1500, storageGb: 50 },
      { providerCode: 'mongodb-atlas', engine: 'MONGODB', providerTier: 'M20', estimatedMonthlyCostCents: 14000, storageGb: 20 },
      { providerCode: 'supabase', engine: 'POSTGRESQL', providerTier: 'small', estimatedMonthlyCostCents: 1500, storageGb: 8 },
      { providerCode: 'aws-rds', engine: 'POSTGRESQL', providerTier: 'db.t4g.small', estimatedMonthlyCostCents: 2600, storageGb: 50 },
    ],
  },
  {
    code: 'professional',
    name: 'Professional',
    description: 'For growing products that need high availability options.',
    monthlyPriceCents: 24900,
    isCustomPricing: false,
    sortOrder: 3,
    entitlements: {
      maxDatabaseInstances: 10,
      includedStorageGb: 200,
      includedTransferGb: 2048,
      features: ['Up to 10 database instances', '200 GB included storage', '2 TB included transfer', 'Advanced backup management', 'High availability options', 'Advanced analytics', 'Team access management', 'Priority technical support'],
      backups: 'ADVANCED',
      monitoring: 'ADVANCED',
      support: 'PRIORITY_TECHNICAL',
      teamCollaboration: true,
      highAvailabilityOptions: true,
    },
    overageRates: { storagePerGbCents: 20, transferPerGbCents: 7, extraInstanceCents: 1500 },
    providerMappings: [
      { providerCode: 'databasemart-vps', engine: 'POSTGRESQL', providerTier: 'professional', estimatedMonthlyCostCents: 3500, storageGb: 200 },
      { providerCode: 'databasemart-vps', engine: 'MYSQL', providerTier: 'professional', estimatedMonthlyCostCents: 3500, storageGb: 200 },
      { providerCode: 'databasemart-vps', engine: 'MONGODB', providerTier: 'professional', estimatedMonthlyCostCents: 3500, storageGb: 200 },
      { providerCode: 'mongodb-atlas', engine: 'MONGODB', providerTier: 'M30', estimatedMonthlyCostCents: 38000, storageGb: 40 },
      { providerCode: 'supabase', engine: 'POSTGRESQL', providerTier: 'medium', estimatedMonthlyCostCents: 6000, storageGb: 8 },
      { providerCode: 'aws-rds', engine: 'POSTGRESQL', providerTier: 'db.m6g.large', estimatedMonthlyCostCents: 14000, storageGb: 100 },
    ],
  },
  {
    code: 'business',
    name: 'Business',
    description: 'For organizations with advanced access control and support needs.',
    monthlyPriceCents: 59900,
    isCustomPricing: false,
    sortOrder: 4,
    entitlements: {
      maxDatabaseInstances: 25,
      includedStorageGb: 500,
      includedTransferGb: 5120,
      features: ['Up to 25 database instances', '500 GB included storage', '5 TB included transfer', 'Advanced monitoring', 'Dedicated support channel', 'Advanced access control', 'Enhanced backup policies', 'Custom deployment options'],
      backups: 'ENHANCED',
      monitoring: 'ADVANCED',
      support: 'DEDICATED_CHANNEL',
      teamCollaboration: true,
      highAvailabilityOptions: true,
    },
    overageRates: { storagePerGbCents: 15, transferPerGbCents: 6, extraInstanceCents: 1200 },
    providerMappings: [
      { providerCode: 'databasemart-vps', engine: 'POSTGRESQL', providerTier: 'business', estimatedMonthlyCostCents: 7500, storageGb: 500 },
      { providerCode: 'databasemart-vps', engine: 'MYSQL', providerTier: 'business', estimatedMonthlyCostCents: 7500, storageGb: 500 },
      { providerCode: 'databasemart-vps', engine: 'MONGODB', providerTier: 'business', estimatedMonthlyCostCents: 7500, storageGb: 500 },
      { providerCode: 'mongodb-atlas', engine: 'MONGODB', providerTier: 'M40', estimatedMonthlyCostCents: 76000, storageGb: 80 },
      { providerCode: 'supabase', engine: 'POSTGRESQL', providerTier: 'large', estimatedMonthlyCostCents: 11000, storageGb: 8 },
      { providerCode: 'aws-rds', engine: 'POSTGRESQL', providerTier: 'db.m6g.xlarge', estimatedMonthlyCostCents: 28000, storageGb: 200 },
    ],
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    description: 'Custom resource allocation, dedicated infrastructure options and tailored agreements.',
    monthlyPriceCents: null,
    isCustomPricing: true,
    sortOrder: 5,
    entitlements: {
      maxDatabaseInstances: null,
      includedStorageGb: null,
      includedTransferGb: null,
      features: ['Custom resource allocation', 'Dedicated infrastructure options', 'Advanced security', 'Custom deployment architecture', 'Enterprise support', 'Custom service agreements', 'Account management'],
      backups: 'CUSTOM',
      monitoring: 'CUSTOM',
      support: 'ENTERPRISE',
      teamCollaboration: true,
      highAvailabilityOptions: true,
    },
    overageRates: { storagePerGbCents: 0, transferPerGbCents: 0, extraInstanceCents: 0 },
    providerMappings: [],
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
        '1 database instance',
        '5 GB included storage',
        '50 GB included transfer',
        'Instant PDF invoice & email receipt',
        'Cancel or switch plans anytime',
      ],
      backups: 'DAILY_WHERE_SUPPORTED',
      monitoring: 'BASIC',
      support: 'COMMUNITY',
      teamCollaboration: false,
      highAvailabilityOptions: false,
    },
    overageRates: { storagePerGbCents: 30, transferPerGbCents: 9, extraInstanceCents: 1500 },
    providerMappings: [
      { providerCode: 'databasemart-vps', engine: 'POSTGRESQL', providerTier: 'daily-test', estimatedMonthlyCostCents: 400, storageGb: 5 },
      { providerCode: 'databasemart-vps', engine: 'MYSQL', providerTier: 'daily-test', estimatedMonthlyCostCents: 400, storageGb: 5 },
      { providerCode: 'databasemart-vps', engine: 'MONGODB', providerTier: 'daily-test', estimatedMonthlyCostCents: 400, storageGb: 5 },
      { providerCode: 'mongodb-atlas', engine: 'MONGODB', providerTier: 'M10', estimatedMonthlyCostCents: 5700, storageGb: 10 },
      { providerCode: 'supabase', engine: 'POSTGRESQL', providerTier: 'micro', estimatedMonthlyCostCents: 1000, storageGb: 8 },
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
        '1 database instance',
        '10 GB included storage',
        '100 GB included transfer',
        'Instant PDF invoice & email receipt',
        'Cancel or switch plans anytime',
      ],
      backups: 'DAILY_WHERE_SUPPORTED',
      monitoring: 'BASIC',
      support: 'COMMUNITY',
      teamCollaboration: false,
      highAvailabilityOptions: false,
    },
    overageRates: { storagePerGbCents: 30, transferPerGbCents: 9, extraInstanceCents: 1500 },
    providerMappings: [
      { providerCode: 'databasemart-vps', engine: 'POSTGRESQL', providerTier: 'weekly-test', estimatedMonthlyCostCents: 500, storageGb: 10 },
      { providerCode: 'databasemart-vps', engine: 'MYSQL', providerTier: 'weekly-test', estimatedMonthlyCostCents: 500, storageGb: 10 },
      { providerCode: 'databasemart-vps', engine: 'MONGODB', providerTier: 'weekly-test', estimatedMonthlyCostCents: 500, storageGb: 10 },
      { providerCode: 'mongodb-atlas', engine: 'MONGODB', providerTier: 'M10', estimatedMonthlyCostCents: 5700, storageGb: 10 },
      { providerCode: 'supabase', engine: 'POSTGRESQL', providerTier: 'micro', estimatedMonthlyCostCents: 1000, storageGb: 8 },
    ],
  },
];

async function seedPlans(): Promise<void> {
  for (const plan of PLAN_SEEDS) {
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
    // Existing plans keep admin-edited pricing: only create when missing, and backfill Database Mart VPS mappings.
    const existing = await prisma.subscriptionPlan.findUnique({ where: { code: plan.code } });
    if (!existing) {
      await prisma.subscriptionPlan.create({
        data: { code: plan.code, annualDiscountPercent: plan.isCustomPricing || plan.dailyPriceCents || plan.weeklyPriceCents ? 0 : 17, ...data },
      });
    } else {
      const existingMappings = (existing.providerMappings as unknown as ProviderPlanMapping[]) ?? [];
      const hasDmvps = existingMappings.some((m) => m.providerCode === ProviderCode.DATABASEMART_VPS);
      const dmvpsDefaults = plan.providerMappings.filter((m) => m.providerCode === ProviderCode.DATABASEMART_VPS);
      const needsCopyRefresh = /auto-?pay/i.test(existing.name);
      if (needsCopyRefresh || (!hasDmvps && dmvpsDefaults.length > 0)) {
        await prisma.subscriptionPlan.update({
          where: { id: existing.id },
          data: {
            ...(needsCopyRefresh
              ? { name: plan.name, description: plan.description, entitlements: plan.entitlements as never }
              : {}),
            ...(!hasDmvps && dmvpsDefaults.length > 0
              ? { providerMappings: [...dmvpsDefaults, ...existingMappings] as never }
              : {}),
          },
        });
      }
    }
  }
}

const PRODUCT_SEEDS = [
  {
    code: 'database',
    name: 'Database Orbit Managed Databases',
    tagline: 'Managed PostgreSQL, MySQL and MongoDB databases on Database Mart VPS infrastructure.',
    sortOrder: 1,
    providerCodes: ['databasemart-vps', 'mongodb-atlas', 'supabase', 'aws-rds'],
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
    tagline: 'Managed MongoDB 7 deployments on dedicated Database Mart VPS nodes.',
    sortOrder: 2,
    providerCodes: ['databasemart-vps', 'mongodb-atlas'],
    features: [
      ['Cluster provisioning', null],
      ['Cluster configuration', 'supportsUpdate'],
      ['Database user management', 'supportsDatabaseUsers'],
      ['Network access management', 'supportsNetworkAccessRules'],
      ['Connection string retrieval', null],
      ['Cluster monitoring', 'supportsMetrics'],
      ['Backup management where supported', 'supportsManualBackup'],
      ['Deployment management', null],
    ],
  },
  {
    code: 'postgresql',
    name: 'Database Orbit PostgreSQL',
    tagline: 'Managed PostgreSQL 16 and MySQL 8.0 on dedicated Database Mart VPS nodes.',
    sortOrder: 3,
    providerCodes: ['databasemart-vps', 'supabase', 'aws-rds'],
    features: [
      ['PostgreSQL project provisioning', null],
      ['Database access management', null],
      ['Connection details', null],
      ['Database monitoring', 'supportsMetrics'],
      ['Backup configuration where supported', 'supportsBackupRestore'],
      ['Project management', null],
    ],
  },
  {
    code: 'backend',
    name: 'Database Orbit Backend',
    tagline: 'Managed backend database infrastructure on Database Mart VPS and supported integrations.',
    sortOrder: 4,
    providerCodes: ['databasemart-vps', 'supabase'],
    features: [
      ['Database services', null],
      ['Authentication integration', 'supportsAuthIntegration'],
      ['API infrastructure', null],
      ['Realtime services where supported', 'supportsRealtime'],
      ['File storage integration', 'supportsObjectStorage'],
      ['Backend project management', null],
    ],
  },
  {
    code: 'storage',
    name: 'Database Orbit Storage',
    tagline: 'S3-compatible object storage on Cloudflare R2.',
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
    tagline: 'Enterprise infrastructure management.',
    sortOrder: 6,
    providerCodes: ['databasemart-vps', 'mongodb-atlas', 'supabase', 'aws-rds', 'cloudflare-r2'],
    features: [
      ['Multiple infrastructure deployments', null],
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
    code: ProviderCode.DATABASEMART_VPS,
    name: 'Database Mart VPS',
    kind: 'DATABASE',
    supportedProducts: ['database', 'mongodb', 'postgresql', 'backend', 'enterprise'],
    regions: [
      ['us-central', 'US Central (Dallas, TX)', 'us-central'],
      ['us-east', 'US East (New York)', 'us-east'],
      ['us-west', 'US West (Los Angeles)', 'us-west'],
      ['eu-west', 'EU West (London)', 'eu-west'],
    ],
    capabilities: {
      supportsCreate: [true, 'Provisions isolated PostgreSQL 16, MySQL 8.0, and MongoDB 7 containers on your Database Mart Linux VPS.'],
      supportsDelete: [true],
      supportsUpdate: [true, 'Live CPU and memory quota resizing via Docker.'],
      supportsMetrics: [true, 'Live CPU, memory, process count, and disk usage via Docker telemetry.'],
      supportsManualBackup: [true, 'On-demand compressed pg_dump / mysqldump / mongodump archives.'],
      supportsBackupRestore: [true, 'In-place restore from compressed snapshots.'],
      supportsPointInTimeRecovery: [false, 'Scheduled/manual snapshots are supported; continuous WAL archiving is optional.'],
      supportsDatabaseUsers: [true, 'Full database user creation and deletion across PostgreSQL, MySQL, and MongoDB.'],
      supportsNetworkAccessRules: [false, 'Managed at the VPS firewall (UFW) level.'],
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
  for (const p of PROVIDER_SEEDS) {
    const isPrimaryVps = p.code === ProviderCode.DATABASEMART_VPS;
    const provider = await prisma.provider.upsert({
      where: { code: p.code },
      // Never touch healthStatus / credentials of an existing provider.
      // Enable Database Mart VPS as the primary provider; keep unconfigured third-party DB providers disabled unless configured.
      update: { name: p.name, kind: p.kind, supportedProducts: p.supportedProducts },
      create: {
        code: p.code,
        name: p.name,
        kind: p.kind,
        supportedProducts: p.supportedProducts,
        isEnabled: isPrimaryVps,
        healthStatus: 'UNCONFIGURED',
      },
    });
    if (isPrimaryVps && !provider.isEnabled) {
      await prisma.provider.update({ where: { id: provider.id }, data: { isEnabled: true } });
    } else if (!isPrimaryVps && p.kind === 'DATABASE' && provider.isEnabled) {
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

async function main(): Promise<void> {
  await seedRbac();
  await seedPlans();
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
