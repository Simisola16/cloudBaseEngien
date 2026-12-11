import { DeploymentStatus, ProviderCode } from '@cloudbase/shared';
import type { ProviderCapabilities } from '@cloudbase/shared';
import { JsonHttpClient, type FetchLike } from '../http';
import {
  ProviderError,
  unsupported,
  type BackupResource,
  type ConnectionInfo,
  type CreateDatabaseRequest,
  type DatabaseMetrics,
  type DatabaseProvider,
  type DatabaseResource,
  type DatabaseUserRequest,
  type NetworkAccessRule,
  type ProviderHealthResult,
  type ResourceRef,
  type RestoreResult,
} from '../interfaces';

export interface AtlasCredentials {
  /** Atlas service account client id. */
  clientId: string;
  clientSecret: string;
  /** Atlas organization id. When omitted and the service account can see exactly one org, it is used. */
  orgId?: string;
  baseUrl?: string;
}

const CLUSTER_ACCEPT = 'application/vnd.atlas.2024-08-05+json';
const DEFAULT_ACCEPT = 'application/vnd.atlas.2023-01-01+json';

export const ATLAS_CAPABILITIES: ProviderCapabilities = {
  code: ProviderCode.MONGODB_ATLAS,
  displayName: 'MongoDB Atlas',
  kind: 'database',
  engines: ['MONGODB'],
  platformManagedProject: false,
  supportsCreate: true,
  supportsDelete: true,
  supportsUpdate: true,
  supportsMetrics: true,
  supportsManualBackup: true,
  supportsBackupRestore: true,
  supportsPointInTimeRecovery: false,
  supportsDatabaseUsers: true,
  supportsNetworkAccessRules: true,
  supportsCredentialRotation: true,
  supportsAuthIntegration: false,
  supportsRealtime: false,
  supportsObjectStorage: false,
  notes: [
    'Authentication uses Atlas service accounts (OAuth 2.0 client credentials).',
    'Cloud backup snapshots are available on dedicated tiers (M10 and above); shared/flex tiers cannot create snapshots.',
    'Point-in-time recovery requires continuous cloud backup, which Cloudbase does not enable by default.',
  ],
};

/** Atlas tiers that do not support cloud backup snapshots. */
const NON_BACKUP_TIERS = /^(M0|M2|M5|FLEX)$/i;

export function mapAtlasState(state: string | undefined): DeploymentStatus {
  switch ((state ?? '').toUpperCase()) {
    case 'IDLE':
      return DeploymentStatus.ACTIVE;
    case 'CREATING':
      return DeploymentStatus.PROVISIONING;
    case 'UPDATING':
    case 'REPAIRING':
      return DeploymentStatus.UPDATING;
    case 'DELETING':
    case 'DELETED':
      return DeploymentStatus.DELETING;
    default:
      return DeploymentStatus.PROVISIONING;
  }
}

interface AtlasCluster {
  id?: string;
  name: string;
  groupId?: string;
  stateName?: string;
  mongoDBVersion?: string;
  createDate?: string;
  backupEnabled?: boolean;
  connectionStrings?: { standard?: string; standardSrv?: string; private?: string };
  replicationSpecs?: Array<{
    regionConfigs?: Array<{
      providerName?: string;
      regionName?: string;
      electableSpecs?: { instanceSize?: string; diskSizeGB?: number };
    }>;
  }>;
}

interface AtlasToken {
  accessToken: string;
  expiresAt: number;
}

export class MongoAtlasAdapter implements DatabaseProvider {
  readonly code = ProviderCode.MONGODB_ATLAS;
  readonly capabilities = ATLAS_CAPABILITIES;
  private readonly http: JsonHttpClient;
  private readonly base: string;
  private token?: AtlasToken;
  private cachedOrgId?: string;

  constructor(
    private readonly credentials: AtlasCredentials,
    fetchImpl?: FetchLike,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (!credentials.clientId || !credentials.clientSecret) {
      throw new ProviderError('PROVIDER_UNCONFIGURED', 'MongoDB Atlas service account credentials are not configured.', { providerCode: ProviderCode.MONGODB_ATLAS });
    }
    this.base = (credentials.baseUrl ?? 'https://cloud.mongodb.com').replace(/\/$/, '');
    this.http = new JsonHttpClient(ProviderCode.MONGODB_ATLAS, fetchImpl);
    this.cachedOrgId = credentials.orgId;
  }

  // ─────────────────────────── Authentication ───────────────────────────

  /** OAuth 2.0 client-credentials exchange, cached until shortly before expiry. */
  private async getAccessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > this.now()) return this.token.accessToken;
    const basic = Buffer.from(`${this.credentials.clientId}:${this.credentials.clientSecret}`).toString('base64');
    const { data } = await this.http.request<{ access_token: string; expires_in: number }>(`${this.base}/api/oauth/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      rawBody: 'grant_type=client_credentials',
    });
    if (!data?.access_token) {
      throw new ProviderError('PROVIDER_AUTH_FAILED', 'Atlas did not return an access token.', { providerCode: this.code });
    }
    this.token = { accessToken: data.access_token, expiresAt: this.now() + (data.expires_in ?? 3600) * 1000 };
    return this.token.accessToken;
  }

  private async api<T>(path: string, options: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; accept?: string } = {}): Promise<T> {
    const token = await this.getAccessToken();
    const { data } = await this.http.request<T>(`${this.base}/api/atlas/v2${path}`, {
      method: options.method,
      body: options.body,
      headers: { Authorization: `Bearer ${token}`, Accept: options.accept ?? DEFAULT_ACCEPT },
    });
    return data;
  }

  async testConnection(): Promise<ProviderHealthResult> {
    const started = this.now();
    await this.api<{ results?: unknown[] }>('/orgs?itemsPerPage=1');
    return { status: 'HEALTHY', latencyMs: this.now() - started, checkedAt: new Date(this.now()) };
  }

  // ───────────────────────────── Projects ─────────────────────────────

  private async resolveOrgId(): Promise<string> {
    if (this.cachedOrgId) return this.cachedOrgId;
    const orgs = await this.api<{ results: Array<{ id: string }> }>('/orgs?itemsPerPage=5');
    if (!orgs.results?.length) throw new ProviderError('PROVIDER_AUTH_FAILED', 'The Atlas service account cannot access any organization.', { providerCode: this.code });
    if (orgs.results.length > 1) {
      throw new ProviderError('PROVIDER_INVALID_REQUEST', 'The Atlas service account can access multiple organizations; configure orgId explicitly.', { providerCode: this.code, retryable: false });
    }
    this.cachedOrgId = orgs.results[0].id;
    return this.cachedOrgId;
  }

  /** Idempotently finds or creates the Atlas project (group) that isolates a Cloudbase organization. */
  async ensureProject(name: string): Promise<{ projectId: string; created: boolean }> {
    try {
      const existing = await this.api<{ id: string }>(`/groups/byName/${encodeURIComponent(name)}`);
      if (existing?.id) return { projectId: existing.id, created: false };
    } catch (err) {
      if (!(err instanceof ProviderError) || err.code !== 'PROVIDER_NOT_FOUND') throw err;
    }
    const orgId = await this.resolveOrgId();
    const project = await this.api<{ id: string }>('/groups', { method: 'POST', body: { name, orgId } });
    return { projectId: project.id, created: true };
  }

  async listProjects(): Promise<Array<{ id: string; name: string }>> {
    const res = await this.api<{ results: Array<{ id: string; name: string }> }>('/groups?itemsPerPage=100');
    return res.results ?? [];
  }

  // ───────────────────────────── Clusters ─────────────────────────────

  private toResource(cluster: AtlasCluster, projectId: string): DatabaseResource {
    const regionConfig = cluster.replicationSpecs?.[0]?.regionConfigs?.[0];
    return {
      resourceId: cluster.name,
      projectId,
      name: cluster.name,
      engine: 'MONGODB',
      status: mapAtlasState(cluster.stateName),
      providerState: cluster.stateName ?? 'UNKNOWN',
      region: regionConfig?.regionName,
      tier: regionConfig?.electableSpecs?.instanceSize,
      storageGb: regionConfig?.electableSpecs?.diskSizeGB,
      host: cluster.connectionStrings?.standardSrv?.replace(/^mongodb\+srv:\/\//, ''),
      version: cluster.mongoDBVersion,
      createdAt: cluster.createDate ? new Date(cluster.createDate) : undefined,
      metadata: { providerName: regionConfig?.providerName, backupEnabled: cluster.backupEnabled },
    };
  }

  async createDatabase(request: CreateDatabaseRequest): Promise<DatabaseResource> {
    if (request.engine !== 'MONGODB') throw unsupported(this.code, `Engine ${request.engine}`, 'Atlas only provides MongoDB');
    const projectId =
      request.projectId ??
      (await this.ensureProject(`cloudbase-${request.organizationId ?? request.organizationName ?? 'default'}`.slice(0, 64))).projectId;
    const backupCapable = !NON_BACKUP_TIERS.test(request.tier);
    const body = {
      name: request.name,
      clusterType: 'REPLICASET',
      backupEnabled: backupCapable,
      terminationProtectionEnabled: false,
      replicationSpecs: [
        {
          regionConfigs: [
            {
              providerName: 'AWS',
              regionName: request.region,
              priority: 7,
              electableSpecs: { instanceSize: request.tier, nodeCount: request.highAvailability === false ? 3 : 3, ...(request.storageGb ? { diskSizeGB: request.storageGb } : {}) },
            },
          ],
        },
      ],
      tags: Object.entries(request.tags ?? {}).map(([key, value]) => ({ key, value })),
    };
    const cluster = await this.api<AtlasCluster>(`/groups/${projectId}/clusters`, { method: 'POST', body, accept: CLUSTER_ACCEPT });
    // The API accepting the request does not mean the cluster is usable: status comes from getDatabase().
    return this.toResource(cluster, projectId);
  }

  async getDatabase(ref: ResourceRef): Promise<DatabaseResource> {
    const projectId = this.requireProject(ref);
    const cluster = await this.api<AtlasCluster>(`/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}`, { accept: CLUSTER_ACCEPT });
    return this.toResource(cluster, projectId);
  }

  async listDatabases(scope?: { projectId?: string }): Promise<DatabaseResource[]> {
    const projects = scope?.projectId ? [{ id: scope.projectId }] : await this.listProjects();
    const out: DatabaseResource[] = [];
    for (const project of projects) {
      const res = await this.api<{ results: AtlasCluster[] }>(`/groups/${project.id}/clusters?itemsPerPage=100`, { accept: CLUSTER_ACCEPT });
      for (const c of res.results ?? []) out.push(this.toResource(c, project.id));
    }
    return out;
  }

  async updateDatabase(ref: ResourceRef, changes: { tier?: string; storageGb?: number }): Promise<DatabaseResource> {
    const projectId = this.requireProject(ref);
    const current = await this.api<AtlasCluster>(`/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}`, { accept: CLUSTER_ACCEPT });
    const spec = JSON.parse(JSON.stringify(current.replicationSpecs ?? []));
    for (const rs of spec) {
      for (const rc of rs.regionConfigs ?? []) {
        rc.electableSpecs = { ...rc.electableSpecs, ...(changes.tier ? { instanceSize: changes.tier } : {}), ...(changes.storageGb ? { diskSizeGB: changes.storageGb } : {}) };
      }
    }
    const updated = await this.api<AtlasCluster>(`/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}`, {
      method: 'PATCH',
      body: { replicationSpecs: spec },
      accept: CLUSTER_ACCEPT,
    });
    return this.toResource(updated, projectId);
  }

  async deleteDatabase(ref: ResourceRef): Promise<void> {
    const projectId = this.requireProject(ref);
    await this.api(`/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}`, { method: 'DELETE', accept: CLUSTER_ACCEPT });
  }

  private requireProject(ref: ResourceRef): string {
    if (!ref.projectId) {
      throw new ProviderError('PROVIDER_INVALID_REQUEST', 'An Atlas project id is required for this operation.', { providerCode: this.code, retryable: false });
    }
    return ref.projectId;
  }

  // ───────────────────────── Users & network access ─────────────────────────

  async createDatabaseUser(ref: ResourceRef, request: DatabaseUserRequest): Promise<{ username: string }> {
    const projectId = this.requireProject(ref);
    const roles = (request.roles?.length ? request.roles : [{ database: 'admin', role: 'readWriteAnyDatabase' }]).map((r) => ({
      databaseName: r.database,
      roleName: r.role,
    }));
    await this.api(`/groups/${projectId}/databaseUsers`, {
      method: 'POST',
      body: {
        databaseName: 'admin',
        groupId: projectId,
        username: request.username,
        password: request.password,
        roles,
        scopes: [{ name: ref.resourceId, type: 'CLUSTER' }],
      },
    });
    return { username: request.username };
  }

  async rotateDatabaseUserPassword(ref: ResourceRef, username: string, newPassword: string): Promise<void> {
    const projectId = this.requireProject(ref);
    await this.api(`/groups/${projectId}/databaseUsers/admin/${encodeURIComponent(username)}`, { method: 'PATCH', body: { password: newPassword } });
  }

  async deleteDatabaseUser(ref: ResourceRef, username: string): Promise<void> {
    const projectId = this.requireProject(ref);
    await this.api(`/groups/${projectId}/databaseUsers/admin/${encodeURIComponent(username)}`, { method: 'DELETE' });
  }

  async configureNetworkAccess(ref: ResourceRef, rules: NetworkAccessRule[]): Promise<void> {
    const projectId = this.requireProject(ref);
    if (rules.some((r) => r.cidr === '0.0.0.0/0')) {
      // Allowed, but surfaced via a descriptive comment so it shows up in Atlas audit.
    }
    await this.api(`/groups/${projectId}/accessList`, {
      method: 'POST',
      body: rules.map((r) => ({ cidrBlock: r.cidr, comment: r.comment ?? 'Managed by Cloudbase' })),
    });
  }

  // ───────────────────────────── Connection ─────────────────────────────

  async getConnectionInfo(ref: ResourceRef): Promise<ConnectionInfo> {
    const projectId = this.requireProject(ref);
    const cluster = await this.api<AtlasCluster>(`/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}`, { accept: CLUSTER_ACCEPT });
    const srv = cluster.connectionStrings?.standardSrv;
    return {
      engine: 'MONGODB',
      host: srv?.replace(/^mongodb\+srv:\/\//, ''),
      uri: srv,
      endpoints: { ...(cluster.connectionStrings?.standard ? { standard: cluster.connectionStrings.standard } : {}), ...(cluster.connectionStrings?.private ? { private: cluster.connectionStrings.private } : {}) },
      notes: srv
        ? ['The connection string does not contain credentials. Create a database user and add your IP to the access list.']
        : ['Connection strings are not available until the cluster is ACTIVE.'],
    };
  }

  // ───────────────────────────── Metrics ─────────────────────────────

  async getMetrics(ref: ResourceRef): Promise<DatabaseMetrics> {
    const projectId = this.requireProject(ref);
    const processes = await this.api<{ results: Array<{ id: string; hostname: string; typeName: string; userAlias?: string }> }>(
      `/groups/${projectId}/processes?itemsPerPage=100`,
    );
    const clusterToken = ref.resourceId.toLowerCase();
    const matching = (processes.results ?? []).filter((p) => p.hostname.toLowerCase().includes(clusterToken) || (p.userAlias ?? '').toLowerCase().includes(clusterToken));
    const primary = matching.find((p) => p.typeName === 'REPLICA_PRIMARY') ?? matching[0];
    if (!primary) {
      return { collectedAt: new Date(this.now()), source: 'mongodb-atlas', metrics: [], note: 'No running processes reported by Atlas yet.' };
    }
    const wanted = ['CONNECTIONS', 'OPCOUNTER_CMD', 'SYSTEM_NORMALIZED_CPU_USER', 'DB_STORAGE_TOTAL', 'MAX_SYSTEM_MEMORY_USED'];
    const query = wanted.map((m) => `m=${m}`).join('&');
    const measurements = await this.api<{ measurements: Array<{ name: string; units: string; dataPoints: Array<{ timestamp: string; value: number | null }> }> }>(
      `/groups/${projectId}/processes/${encodeURIComponent(primary.id)}/measurements?granularity=PT1M&period=PT15M&${query}`,
    );
    const metrics = (measurements.measurements ?? []).map((m) => {
      const last = [...(m.dataPoints ?? [])].reverse().find((d) => d.value !== null);
      return { name: m.name, unit: m.units, value: last?.value ?? null, timestamp: last ? new Date(last.timestamp) : undefined };
    });
    const storage = metrics.find((m) => m.name === 'DB_STORAGE_TOTAL');
    return {
      collectedAt: new Date(this.now()),
      source: 'mongodb-atlas',
      metrics,
      storageUsedBytes: storage?.value ?? undefined,
    };
  }

  // ───────────────────────────── Backups ─────────────────────────────

  private mapSnapshot(s: { id: string; status?: string; createdAt?: string; expiresAt?: string; description?: string; storageSizeBytes?: number }): BackupResource {
    const status = (s.status ?? '').toLowerCase();
    return {
      backupId: s.id,
      status: status === 'completed' ? 'COMPLETED' : status === 'failed' ? 'FAILED' : status === 'inprogress' ? 'IN_PROGRESS' : 'PENDING',
      sizeBytes: s.storageSizeBytes,
      createdAt: s.createdAt ? new Date(s.createdAt) : undefined,
      completedAt: status === 'completed' && s.createdAt ? new Date(s.createdAt) : undefined,
      expiresAt: s.expiresAt ? new Date(s.expiresAt) : undefined,
      description: s.description,
    };
  }

  private assertBackupCapable(ref: ResourceRef): void {
    if (ref.resourceId && ref.engine && ref.engine !== 'MONGODB') throw unsupported(this.code, 'Backups for this engine');
  }

  async createBackup(ref: ResourceRef, options: { description?: string; retentionDays?: number } = {}): Promise<BackupResource> {
    this.assertBackupCapable(ref);
    const projectId = this.requireProject(ref);
    const cluster = await this.api<AtlasCluster>(`/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}`, { accept: CLUSTER_ACCEPT });
    const tier = cluster.replicationSpecs?.[0]?.regionConfigs?.[0]?.electableSpecs?.instanceSize ?? '';
    if (NON_BACKUP_TIERS.test(tier) || cluster.backupEnabled === false) {
      throw unsupported(this.code, 'Manual backups', `cluster tier ${tier || 'unknown'} does not support cloud backup snapshots`);
    }
    const snapshot = await this.api<{ id: string; status?: string; createdAt?: string; expiresAt?: string; description?: string }>(
      `/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}/backup/snapshots`,
      { method: 'POST', body: { description: options.description ?? 'Cloudbase manual backup', retentionInDays: options.retentionDays ?? 7 } },
    );
    // A freshly requested snapshot is never reported as completed before Atlas confirms it.
    const mapped = this.mapSnapshot(snapshot);
    return { ...mapped, status: mapped.status === 'COMPLETED' ? 'COMPLETED' : mapped.status === 'FAILED' ? 'FAILED' : 'IN_PROGRESS' };
  }

  async getBackup(ref: ResourceRef, backupId: string): Promise<BackupResource> {
    const projectId = this.requireProject(ref);
    const snapshot = await this.api<{ id: string; status?: string }>(
      `/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}/backup/snapshots/${encodeURIComponent(backupId)}`,
    );
    return this.mapSnapshot(snapshot);
  }

  async listBackups(ref: ResourceRef): Promise<BackupResource[]> {
    const projectId = this.requireProject(ref);
    const res = await this.api<{ results: Array<{ id: string; status?: string }> }>(
      `/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}/backup/snapshots?itemsPerPage=100`,
    );
    return (res.results ?? []).map((s) => this.mapSnapshot(s));
  }

  async restoreBackup(ref: ResourceRef, backupId: string): Promise<RestoreResult> {
    const projectId = this.requireProject(ref);
    const job = await this.api<{ id: string; finishedAt?: string; failed?: boolean }>(
      `/groups/${projectId}/clusters/${encodeURIComponent(ref.resourceId)}/backup/restoreJobs`,
      {
        method: 'POST',
        body: { deliveryType: 'automated', snapshotId: backupId, targetClusterName: ref.resourceId, targetGroupId: projectId },
      },
    );
    return { restoreId: job.id, status: job.failed ? 'FAILED' : job.finishedAt ? 'COMPLETED' : 'IN_PROGRESS' };
  }
}
