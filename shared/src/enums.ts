/**
 * Domain enumerations shared by every Cloudbase app and package.
 * Values intentionally mirror the Prisma enums in @cloudbase/database.
 */

export const UserRole = {
  CUSTOMER: 'CUSTOMER',
  ORGANIZATION_OWNER: 'ORGANIZATION_OWNER',
  ORGANIZATION_ADMIN: 'ORGANIZATION_ADMIN',
  DEVELOPER: 'DEVELOPER',
  BILLING_MANAGER: 'BILLING_MANAGER',
  SUPPORT_AGENT: 'SUPPORT_AGENT',
  PLATFORM_ADMIN: 'PLATFORM_ADMIN',
  SUPER_ADMIN: 'SUPER_ADMIN',
} as const;
export type UserRole = (typeof UserRole)[keyof typeof UserRole];

/** Roles that can be assigned inside an organization (tenant scope). */
export const OrganizationRole = {
  ORGANIZATION_OWNER: 'ORGANIZATION_OWNER',
  ORGANIZATION_ADMIN: 'ORGANIZATION_ADMIN',
  DEVELOPER: 'DEVELOPER',
  BILLING_MANAGER: 'BILLING_MANAGER',
  CUSTOMER: 'CUSTOMER',
} as const;
export type OrganizationRole = (typeof OrganizationRole)[keyof typeof OrganizationRole];

/** Roles that grant platform (control-plane) staff access. */
export const PLATFORM_STAFF_ROLES: readonly UserRole[] = [
  UserRole.SUPPORT_AGENT,
  UserRole.PLATFORM_ADMIN,
  UserRole.SUPER_ADMIN,
];

export const ProviderCode = {
  DATABASEMART_VPS: 'databasemart-vps',
  MONGODB_ATLAS: 'mongodb-atlas',
  SUPABASE: 'supabase',
  AWS_RDS: 'aws-rds',
  CLOUDFLARE_R2: 'cloudflare-r2',
} as const;
export type ProviderCode = (typeof ProviderCode)[keyof typeof ProviderCode];

export const ProviderHealthStatus = {
  UNCONFIGURED: 'UNCONFIGURED',
  HEALTHY: 'HEALTHY',
  DEGRADED: 'DEGRADED',
  OUTAGE: 'OUTAGE',
  UNKNOWN: 'UNKNOWN',
} as const;
export type ProviderHealthStatus = (typeof ProviderHealthStatus)[keyof typeof ProviderHealthStatus];

export const DatabaseEngine = {
  MONGODB: 'MONGODB',
  POSTGRESQL: 'POSTGRESQL',
  MYSQL: 'MYSQL',
} as const;
export type DatabaseEngine = (typeof DatabaseEngine)[keyof typeof DatabaseEngine];

/** Lifecycle state of a deployment, as confirmed by the external provider. */
export const DeploymentStatus = {
  PENDING: 'PENDING',
  QUEUED: 'QUEUED',
  PROVISIONING: 'PROVISIONING',
  ACTIVE: 'ACTIVE',
  UPDATING: 'UPDATING',
  DELETING: 'DELETING',
  DELETED: 'DELETED',
  FAILED: 'FAILED',
  SUSPENDED: 'SUSPENDED',
} as const;
export type DeploymentStatus = (typeof DeploymentStatus)[keyof typeof DeploymentStatus];

export const JobType = {
  PROVISION: 'PROVISION',
  UPDATE: 'UPDATE',
  DELETE: 'DELETE',
  BACKUP: 'BACKUP',
  RESTORE: 'RESTORE',
  ROTATE_CREDENTIALS: 'ROTATE_CREDENTIALS',
  CREATE_USER: 'CREATE_USER',
} as const;
export type JobType = (typeof JobType)[keyof typeof JobType];

export const BackupStatus = {
  PENDING: 'PENDING',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  RESTORING: 'RESTORING',
  EXPIRED: 'EXPIRED',
} as const;
export type BackupStatus = (typeof BackupStatus)[keyof typeof BackupStatus];

export const UsageType = {
  STORAGE_GB: 'STORAGE_GB',
  DATABASE_INSTANCES: 'DATABASE_INSTANCES',
  COMPUTE_HOURS: 'COMPUTE_HOURS',
  DATA_TRANSFER_GB: 'DATA_TRANSFER_GB',
  BACKUP_STORAGE_GB: 'BACKUP_STORAGE_GB',
  OBJECT_STORAGE_GB: 'OBJECT_STORAGE_GB',
  OBJECT_OPERATIONS: 'OBJECT_OPERATIONS',
} as const;
export type UsageType = (typeof UsageType)[keyof typeof UsageType];

export const ReconciliationStatus = {
  ESTIMATED: 'ESTIMATED',
  RECONCILED: 'RECONCILED',
  DISPUTED: 'DISPUTED',
  FINALIZED: 'FINALIZED',
} as const;
export type ReconciliationStatus = (typeof ReconciliationStatus)[keyof typeof ReconciliationStatus];

export const BillingLedgerEntryType = {
  SUBSCRIPTION_CHARGE: 'SUBSCRIPTION_CHARGE',
  USAGE_CHARGE: 'USAGE_CHARGE',
  CREDIT: 'CREDIT',
  REFUND: 'REFUND',
  ADJUSTMENT: 'ADJUSTMENT',
  PROVIDER_COST: 'PROVIDER_COST',
  INVOICE: 'INVOICE',
} as const;
export type BillingLedgerEntryType =
  (typeof BillingLedgerEntryType)[keyof typeof BillingLedgerEntryType];

export const InvoiceStatus = {
  DRAFT: 'DRAFT',
  OPEN: 'OPEN',
  PAID: 'PAID',
  VOID: 'VOID',
  UNCOLLECTIBLE: 'UNCOLLECTIBLE',
} as const;
export type InvoiceStatus = (typeof InvoiceStatus)[keyof typeof InvoiceStatus];

export const PaymentStatus = {
  PENDING: 'PENDING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

export const SubscriptionStatus = {
  INCOMPLETE: 'INCOMPLETE',
  TRIALING: 'TRIALING',
  ACTIVE: 'ACTIVE',
  PAST_DUE: 'PAST_DUE',
  CANCELED: 'CANCELED',
  UNPAID: 'UNPAID',
} as const;
export type SubscriptionStatus = (typeof SubscriptionStatus)[keyof typeof SubscriptionStatus];

export const BillingInterval = {
  DAILY: 'DAILY',
  WEEKLY: 'WEEKLY',
  MONTHLY: 'MONTHLY',
  ANNUAL: 'ANNUAL',
} as const;
export type BillingInterval = (typeof BillingInterval)[keyof typeof BillingInterval];

export const TicketPriority = {
  LOW: 'LOW',
  NORMAL: 'NORMAL',
  HIGH: 'HIGH',
  URGENT: 'URGENT',
} as const;
export type TicketPriority = (typeof TicketPriority)[keyof typeof TicketPriority];

export const TicketStatus = {
  OPEN: 'OPEN',
  PENDING_CUSTOMER: 'PENDING_CUSTOMER',
  PENDING_SUPPORT: 'PENDING_SUPPORT',
  RESOLVED: 'RESOLVED',
  CLOSED: 'CLOSED',
} as const;
export type TicketStatus = (typeof TicketStatus)[keyof typeof TicketStatus];

export const IncidentStatus = {
  INVESTIGATING: 'INVESTIGATING',
  IDENTIFIED: 'IDENTIFIED',
  MONITORING: 'MONITORING',
  RESOLVED: 'RESOLVED',
  SCHEDULED: 'SCHEDULED',
} as const;
export type IncidentStatus = (typeof IncidentStatus)[keyof typeof IncidentStatus];

export const ComponentStatus = {
  OPERATIONAL: 'OPERATIONAL',
  DEGRADED_PERFORMANCE: 'DEGRADED_PERFORMANCE',
  PARTIAL_OUTAGE: 'PARTIAL_OUTAGE',
  MAJOR_OUTAGE: 'MAJOR_OUTAGE',
  UNDER_MAINTENANCE: 'UNDER_MAINTENANCE',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
} as const;
export type ComponentStatus = (typeof ComponentStatus)[keyof typeof ComponentStatus];

export const AccountStatus = {
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  PENDING_VERIFICATION: 'PENDING_VERIFICATION',
} as const;
export type AccountStatus = (typeof AccountStatus)[keyof typeof AccountStatus];

export const BucketAccess = {
  PRIVATE: 'PRIVATE',
  PUBLIC_READ: 'PUBLIC_READ',
} as const;
export type BucketAccess = (typeof BucketAccess)[keyof typeof BucketAccess];
