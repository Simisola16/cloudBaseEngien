import {
  RDSClient,
  CreateDBInstanceCommand,
  DescribeDBInstancesCommand,
  ModifyDBInstanceCommand,
  DeleteDBInstanceCommand,
  CreateDBSnapshotCommand,
  DescribeDBSnapshotsCommand,
  RestoreDBInstanceFromDBSnapshotCommand,
  type DBInstance,
  type DBSnapshot,
} from '@aws-sdk/client-rds';
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { DeploymentStatus, ProviderCode } from '@cloudbase/shared';
import type { ProviderCapabilities } from '@cloudbase/shared';
import { translateAwsError } from '../http';
import {
  ProviderError,
  unsupported,
  type BackupResource,
  type ConnectionInfo,
  type CreateDatabaseRequest,
  type DatabaseMetrics,
  type DatabaseProvider,
  type DatabaseResource,
  type MetricPoint,
  type ProviderHealthResult,
  type ResourceRef,
  type RestoreResult,
} from '../interfaces';

export interface AwsRdsCredentials {
  region: string;
  /**
   * Optional static credentials. Prefer an IAM role (leave both unset and the AWS default
   * credential provider chain is used). If static keys are used they must be restricted to
   * rds:* on tagged resources and cloudwatch:GetMetricStatistics.
   */
  accessKeyId?: string;
  secretAccessKey?: string;
  /** VPC security groups applied to new instances (network access control lives in AWS). */
  vpcSecurityGroupIds?: string[];
  dbSubnetGroupName?: string;
  /** Instances are private unless explicitly enabled by the administrator. */
  publiclyAccessible?: boolean;
}

export const AWS_RDS_CAPABILITIES: ProviderCapabilities = {
  code: ProviderCode.AWS_RDS,
  displayName: 'Amazon RDS',
  kind: 'database',
  engines: ['POSTGRESQL', 'MYSQL'],
  platformManagedProject: false,
  supportsCreate: true,
  supportsDelete: true,
  supportsUpdate: true,
  supportsMetrics: true,
  supportsManualBackup: true,
  supportsBackupRestore: true,
  supportsPointInTimeRecovery: true,
  supportsDatabaseUsers: false,
  supportsNetworkAccessRules: false,
  supportsCredentialRotation: true,
  supportsAuthIntegration: false,
  supportsRealtime: false,
  supportsObjectStorage: false,
  notes: [
    'Supports PostgreSQL and MySQL engines. Instances are encrypted at rest and private by default.',
    'Network access is governed by VPC security groups supplied by the administrator, not by the RDS API.',
    'Restoring a snapshot creates a new DB instance (RDS does not restore in place).',
    'Point-in-time recovery depends on automated backups (retention > 0).',
    'Database-level users are managed inside the engine; only the master user password is rotated through RDS.',
  ],
};

const ENGINE_MAP = { POSTGRESQL: 'postgres', MYSQL: 'mysql' } as const;

export function mapRdsStatus(status: string | undefined): DeploymentStatus {
  switch ((status ?? '').toLowerCase()) {
    case 'available':
      return DeploymentStatus.ACTIVE;
    case 'creating':
    case 'backing-up':
    case 'starting':
      return DeploymentStatus.PROVISIONING;
    case 'deleting':
      return DeploymentStatus.DELETING;
    case 'stopped':
    case 'stopping':
      return DeploymentStatus.SUSPENDED;
    case 'failed':
    case 'incompatible-credentials':
    case 'incompatible-network':
    case 'incompatible-option-group':
    case 'incompatible-parameters':
    case 'incompatible-restore':
    case 'storage-full':
    case 'restore-error':
      return DeploymentStatus.FAILED;
    default:
      // modifying, upgrading, maintenance, renaming, resetting-master-credentials, storage-optimization, ...
      return DeploymentStatus.UPDATING;
  }
}

export interface AwsRdsClients {
  rds: (region: string) => RDSClient;
  cloudwatch: (region: string) => CloudWatchClient;
}

export class AwsRdsAdapter implements DatabaseProvider {
  readonly code = ProviderCode.AWS_RDS;
  readonly capabilities = AWS_RDS_CAPABILITIES;
  private readonly rdsClients = new Map<string, RDSClient>();
  private readonly cwClients = new Map<string, CloudWatchClient>();

  constructor(
    private readonly credentials: AwsRdsCredentials,
    private readonly overrides?: Partial<AwsRdsClients>,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (!credentials.region) {
      throw new ProviderError('PROVIDER_UNCONFIGURED', 'The AWS region for Amazon RDS is not configured.', { providerCode: ProviderCode.AWS_RDS });
    }
    if (Boolean(credentials.accessKeyId) !== Boolean(credentials.secretAccessKey)) {
      throw new ProviderError('PROVIDER_UNCONFIGURED', 'AWS credentials are incomplete: provide both access key id and secret, or neither to use an IAM role.', { providerCode: ProviderCode.AWS_RDS });
    }
  }

  private clientConfig(region: string) {
    return {
      region,
      ...(this.credentials.accessKeyId && this.credentials.secretAccessKey
        ? { credentials: { accessKeyId: this.credentials.accessKeyId, secretAccessKey: this.credentials.secretAccessKey } }
        : {}),
    };
  }

  private rds(region?: string): RDSClient {
    const r = region ?? this.credentials.region;
    if (this.overrides?.rds) return this.overrides.rds(r);
    let c = this.rdsClients.get(r);
    if (!c) {
      c = new RDSClient(this.clientConfig(r));
      this.rdsClients.set(r, c);
    }
    return c;
  }

  private cloudwatch(region?: string): CloudWatchClient {
    const r = region ?? this.credentials.region;
    if (this.overrides?.cloudwatch) return this.overrides.cloudwatch(r);
    let c = this.cwClients.get(r);
    if (!c) {
      c = new CloudWatchClient(this.clientConfig(r));
      this.cwClients.set(r, c);
    }
    return c;
  }

  async testConnection(): Promise<ProviderHealthResult> {
    const started = this.now();
    try {
      await this.rds().send(new DescribeDBInstancesCommand({ MaxRecords: 20 }));
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
    return { status: 'HEALTHY', latencyMs: this.now() - started, checkedAt: new Date(this.now()) };
  }

  private toResource(i: DBInstance, region?: string): DatabaseResource {
    const engine = (i.Engine ?? '').startsWith('mysql') || (i.Engine ?? '').startsWith('mariadb') ? 'MYSQL' : 'POSTGRESQL';
    return {
      resourceId: i.DBInstanceIdentifier ?? '',
      name: i.DBInstanceIdentifier ?? '',
      engine,
      status: mapRdsStatus(i.DBInstanceStatus),
      providerState: i.DBInstanceStatus ?? 'unknown',
      region: region ?? this.credentials.region,
      tier: i.DBInstanceClass,
      storageGb: i.AllocatedStorage,
      host: i.Endpoint?.Address,
      port: i.Endpoint?.Port,
      version: i.EngineVersion,
      createdAt: i.InstanceCreateTime,
      metadata: { multiAz: i.MultiAZ, storageEncrypted: i.StorageEncrypted, publiclyAccessible: i.PubliclyAccessible, backupRetentionPeriod: i.BackupRetentionPeriod, arn: i.DBInstanceArn },
    };
  }

  async createDatabase(request: CreateDatabaseRequest): Promise<DatabaseResource> {
    const engine = ENGINE_MAP[request.engine as keyof typeof ENGINE_MAP];
    if (!engine) throw unsupported(this.code, `Engine ${request.engine}`, 'Amazon RDS adapter supports PostgreSQL and MySQL');
    if (!request.adminPassword) {
      throw new ProviderError('PROVIDER_INVALID_REQUEST', 'A master password is required to create an RDS instance.', { providerCode: this.code, retryable: false });
    }
    const region = request.region || this.credentials.region;
    try {
      const out = await this.rds(region).send(
        new CreateDBInstanceCommand({
          DBInstanceIdentifier: request.name,
          DBInstanceClass: request.tier,
          Engine: engine,
          AllocatedStorage: request.storageGb ?? 20,
          MasterUsername: request.adminUsername ?? (engine === 'postgres' ? 'cloudbase_admin' : 'cloudbase_admin'),
          MasterUserPassword: request.adminPassword,
          MultiAZ: request.highAvailability ?? false,
          BackupRetentionPeriod: request.backupRetentionDays ?? 7,
          StorageEncrypted: true,
          PubliclyAccessible: this.credentials.publiclyAccessible ?? false,
          DeletionProtection: false,
          ...(this.credentials.vpcSecurityGroupIds?.length ? { VpcSecurityGroupIds: this.credentials.vpcSecurityGroupIds } : {}),
          ...(this.credentials.dbSubnetGroupName ? { DBSubnetGroupName: this.credentials.dbSubnetGroupName } : {}),
          Tags: [
            { Key: 'cloudbase:managed', Value: 'true' },
            ...(request.organizationId ? [{ Key: 'cloudbase:organization', Value: request.organizationId }] : []),
            ...Object.entries(request.tags ?? {}).map(([Key, Value]) => ({ Key, Value })),
          ],
        }),
      );
      // The instance is "creating" at this point; readiness is confirmed by polling getDatabase().
      return this.toResource(out.DBInstance ?? { DBInstanceIdentifier: request.name, DBInstanceStatus: 'creating' }, region);
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async getDatabase(ref: ResourceRef): Promise<DatabaseResource> {
    try {
      const out = await this.rds(ref.region).send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: ref.resourceId }));
      const instance = out.DBInstances?.[0];
      if (!instance) throw new ProviderError('PROVIDER_NOT_FOUND', 'The resource was not found at the provider.', { providerCode: this.code });
      return this.toResource(instance, ref.region);
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async listDatabases(scope?: { region?: string }): Promise<DatabaseResource[]> {
    try {
      const out = await this.rds(scope?.region).send(new DescribeDBInstancesCommand({ MaxRecords: 100 }));
      return (out.DBInstances ?? []).map((i) => this.toResource(i, scope?.region));
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async updateDatabase(ref: ResourceRef, changes: { tier?: string; storageGb?: number; backupRetentionDays?: number }): Promise<DatabaseResource> {
    try {
      const out = await this.rds(ref.region).send(
        new ModifyDBInstanceCommand({
          DBInstanceIdentifier: ref.resourceId,
          ApplyImmediately: true,
          ...(changes.tier ? { DBInstanceClass: changes.tier } : {}),
          ...(changes.storageGb ? { AllocatedStorage: changes.storageGb } : {}),
          ...(changes.backupRetentionDays !== undefined ? { BackupRetentionPeriod: changes.backupRetentionDays } : {}),
        }),
      );
      return this.toResource(out.DBInstance ?? { DBInstanceIdentifier: ref.resourceId, DBInstanceStatus: 'modifying' }, ref.region);
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async deleteDatabase(ref: ResourceRef): Promise<void> {
    try {
      await this.rds(ref.region).send(
        new DeleteDBInstanceCommand({
          DBInstanceIdentifier: ref.resourceId,
          // A final snapshot protects against accidental customer deletion.
          SkipFinalSnapshot: false,
          FinalDBSnapshotIdentifier: `${ref.resourceId}-final-${this.now()}`.slice(0, 255),
          DeleteAutomatedBackups: false,
        }),
      );
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async rotateMasterPassword(ref: ResourceRef, newPassword: string): Promise<void> {
    try {
      await this.rds(ref.region).send(new ModifyDBInstanceCommand({ DBInstanceIdentifier: ref.resourceId, MasterUserPassword: newPassword, ApplyImmediately: true }));
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async getConnectionInfo(ref: ResourceRef): Promise<ConnectionInfo> {
    const db = await this.getDatabase(ref);
    const scheme = db.engine === 'MYSQL' ? 'mysql' : 'postgresql';
    return {
      engine: db.engine,
      host: db.host,
      port: db.port,
      database: undefined,
      username: 'cloudbase_admin',
      uri: db.host ? `${scheme}://cloudbase_admin@${db.host}:${db.port}/` : undefined,
      notes: [
        db.host ? 'The master password is stored encrypted by Cloudbase and never returned here.' : 'The endpoint is not available until the instance is ACTIVE.',
        db.metadata?.publiclyAccessible ? 'This instance is publicly accessible; restrict access with security groups.' : 'This instance is private to its VPC.',
      ],
    };
  }

  async getMetrics(ref: ResourceRef): Promise<DatabaseMetrics> {
    const end = new Date(this.now());
    const start = new Date(end.getTime() - 15 * 60 * 1000);
    const wanted: Array<[string, string, string]> = [
      ['CPUUtilization', 'Percent', 'Average'],
      ['DatabaseConnections', 'Count', 'Average'],
      ['FreeStorageSpace', 'Bytes', 'Average'],
      ['FreeableMemory', 'Bytes', 'Average'],
    ];
    const metrics: MetricPoint[] = [];
    try {
      for (const [name, unit, stat] of wanted) {
        const out = await this.cloudwatch(ref.region).send(
          new GetMetricStatisticsCommand({
            Namespace: 'AWS/RDS',
            MetricName: name,
            Dimensions: [{ Name: 'DBInstanceIdentifier', Value: ref.resourceId }],
            StartTime: start,
            EndTime: end,
            Period: 300,
            Statistics: [stat as 'Average'],
          }),
        );
        const points = [...(out.Datapoints ?? [])].sort((a, b) => (a.Timestamp?.getTime() ?? 0) - (b.Timestamp?.getTime() ?? 0));
        const last = points[points.length - 1];
        metrics.push({ name, unit, value: last?.Average ?? null, timestamp: last?.Timestamp });
      }
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
    return { collectedAt: end, source: 'aws-cloudwatch', metrics };
  }

  private mapSnapshot(s: DBSnapshot): BackupResource {
    const status = (s.Status ?? '').toLowerCase();
    return {
      backupId: s.DBSnapshotIdentifier ?? '',
      status: status === 'available' ? 'COMPLETED' : status === 'failed' ? 'FAILED' : status === 'creating' ? 'IN_PROGRESS' : 'PENDING',
      sizeBytes: s.AllocatedStorage ? s.AllocatedStorage * 1024 ** 3 : undefined,
      createdAt: s.SnapshotCreateTime,
      completedAt: status === 'available' ? s.SnapshotCreateTime : undefined,
    };
  }

  async createBackup(ref: ResourceRef, options: { description?: string } = {}): Promise<BackupResource> {
    try {
      const out = await this.rds(ref.region).send(
        new CreateDBSnapshotCommand({
          DBInstanceIdentifier: ref.resourceId,
          DBSnapshotIdentifier: `${ref.resourceId}-cb-${this.now()}`.slice(0, 255),
          Tags: [{ Key: 'cloudbase:managed', Value: 'true' }, ...(options.description ? [{ Key: 'cloudbase:description', Value: options.description.slice(0, 200) }] : [])],
        }),
      );
      const mapped = this.mapSnapshot(out.DBSnapshot ?? {});
      // Snapshot is always "creating" at request time; completion must be confirmed by getBackup().
      return { ...mapped, status: mapped.status === 'COMPLETED' ? 'COMPLETED' : mapped.status === 'FAILED' ? 'FAILED' : 'IN_PROGRESS' };
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async getBackup(ref: ResourceRef, backupId: string): Promise<BackupResource> {
    try {
      const out = await this.rds(ref.region).send(new DescribeDBSnapshotsCommand({ DBSnapshotIdentifier: backupId }));
      const snap = out.DBSnapshots?.[0];
      if (!snap) throw new ProviderError('PROVIDER_NOT_FOUND', 'The backup was not found at the provider.', { providerCode: this.code });
      return this.mapSnapshot(snap);
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async listBackups(ref: ResourceRef): Promise<BackupResource[]> {
    try {
      const out = await this.rds(ref.region).send(new DescribeDBSnapshotsCommand({ DBInstanceIdentifier: ref.resourceId, MaxRecords: 100 }));
      return (out.DBSnapshots ?? []).map((s) => this.mapSnapshot(s));
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }

  async restoreBackup(ref: ResourceRef, backupId: string): Promise<RestoreResult> {
    const targetId = `${ref.resourceId}-restore-${this.now()}`.slice(0, 63);
    try {
      const out = await this.rds(ref.region).send(
        new RestoreDBInstanceFromDBSnapshotCommand({
          DBInstanceIdentifier: targetId,
          DBSnapshotIdentifier: backupId,
          PubliclyAccessible: this.credentials.publiclyAccessible ?? false,
          ...(this.credentials.vpcSecurityGroupIds?.length ? { VpcSecurityGroupIds: this.credentials.vpcSecurityGroupIds } : {}),
          ...(this.credentials.dbSubnetGroupName ? { DBSubnetGroupName: this.credentials.dbSubnetGroupName } : {}),
          Tags: [{ Key: 'cloudbase:managed', Value: 'true' }, { Key: 'cloudbase:restored-from', Value: backupId.slice(0, 200) }],
        }),
      );
      return { restoreId: out.DBInstance?.DBInstanceIdentifier ?? targetId, status: 'IN_PROGRESS', targetResourceId: out.DBInstance?.DBInstanceIdentifier ?? targetId };
    } catch (err) {
      throw translateAwsError(this.code, err);
    }
  }
}
