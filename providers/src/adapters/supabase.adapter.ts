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
  type ProviderHealthResult,
  type ResourceRef,
  type RestoreResult,
} from '../interfaces';

export interface SupabaseCredentials {
  /** Personal/organization access token for the Supabase Management API. */
  accessToken: string;
  /** Supabase organization slug projects are created in. When omitted, the single accessible organization is used. */
  organizationSlug?: string;
  baseUrl?: string;
}

export const SUPABASE_CAPABILITIES: ProviderCapabilities = {
  code: ProviderCode.SUPABASE,
  displayName: 'Supabase',
  kind: 'database',
  engines: ['POSTGRESQL'],
  platformManagedProject: true,
  supportsCreate: true,
  supportsDelete: true,
  supportsUpdate: false,
  supportsMetrics: true,
  supportsManualBackup: false,
  supportsBackupRestore: false,
  supportsPointInTimeRecovery: false,
  supportsDatabaseUsers: false,
  supportsNetworkAccessRules: false,
  supportsCredentialRotation: false,
  supportsAuthIntegration: true,
  supportsRealtime: true,
  supportsObjectStorage: true,
  notes: [
    'A Supabase project is a platform resource (PostgreSQL + Auth + Realtime + Storage + REST), not a bare database instance.',
    'Backups are managed by Supabase; the Management API exposes backup listings but not on-demand backups or restores.',
    'Point-in-time recovery is only available on eligible Supabase plans and is configured in Supabase.',
    'Metrics are limited to service health information exposed by the Management API.',
  ],
};

export function mapSupabaseStatus(status: string | undefined): DeploymentStatus {
  switch ((status ?? '').toUpperCase()) {
    case 'ACTIVE_HEALTHY':
      return DeploymentStatus.ACTIVE;
    case 'COMING_UP':
    case 'UNKNOWN':
      return DeploymentStatus.PROVISIONING;
    case 'GOING_DOWN':
      return DeploymentStatus.DELETING;
    case 'REMOVED':
      return DeploymentStatus.DELETED;
    case 'INACTIVE':
    case 'PAUSING':
    case 'PAUSED':
      return DeploymentStatus.SUSPENDED;
    case 'RESTORING':
    case 'UPGRADING':
    case 'RESIZING':
    case 'PAUSE_FAILED':
      return DeploymentStatus.UPDATING;
    case 'INIT_FAILED':
    case 'ACTIVE_UNHEALTHY':
    case 'RESTORE_FAILED':
      return DeploymentStatus.FAILED;
    default:
      return DeploymentStatus.PROVISIONING;
  }
}

interface SupabaseProject {
  id: string;
  ref?: string;
  name: string;
  organization_id?: string;
  organization_slug?: string;
  region?: string;
  status?: string;
  created_at?: string;
  database?: { host?: string; version?: string };
}

export class SupabaseAdapter implements DatabaseProvider {
  readonly code = ProviderCode.SUPABASE;
  readonly capabilities = SUPABASE_CAPABILITIES;
  private readonly http: JsonHttpClient;
  private readonly base: string;
  private cachedOrgSlug?: string;

  constructor(
    private readonly credentials: SupabaseCredentials,
    fetchImpl?: FetchLike,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (!credentials.accessToken) {
      throw new ProviderError('PROVIDER_UNCONFIGURED', 'The Supabase access token is not configured.', { providerCode: ProviderCode.SUPABASE });
    }
    this.base = (credentials.baseUrl ?? 'https://api.supabase.com').replace(/\/$/, '');
    this.http = new JsonHttpClient(ProviderCode.SUPABASE, fetchImpl);
    this.cachedOrgSlug = credentials.organizationSlug;
  }

  private async api<T>(path: string, options: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown } = {}): Promise<T> {
    const { data } = await this.http.request<T>(`${this.base}/v1${path}`, {
      method: options.method,
      body: options.body,
      headers: { Authorization: `Bearer ${this.credentials.accessToken}` },
    });
    return data;
  }

  async testConnection(): Promise<ProviderHealthResult> {
    const started = this.now();
    await this.api<unknown[]>('/organizations');
    return { status: 'HEALTHY', latencyMs: this.now() - started, checkedAt: new Date(this.now()) };
  }

  // ───────────────────────────── Organizations ─────────────────────────────

  async listOrganizations(): Promise<Array<{ id: string; slug?: string; name: string }>> {
    return this.api<Array<{ id: string; slug?: string; name: string }>>('/organizations');
  }

  private async resolveOrganizationSlug(): Promise<string> {
    if (this.cachedOrgSlug) return this.cachedOrgSlug;
    const orgs = await this.listOrganizations();
    if (!orgs.length) throw new ProviderError('PROVIDER_AUTH_FAILED', 'The Supabase access token cannot access any organization.', { providerCode: this.code });
    if (orgs.length > 1) {
      throw new ProviderError('PROVIDER_INVALID_REQUEST', 'The Supabase token can access multiple organizations; configure organizationSlug explicitly.', { providerCode: this.code, retryable: false });
    }
    this.cachedOrgSlug = orgs[0].slug ?? orgs[0].id;
    return this.cachedOrgSlug;
  }

  // ───────────────────────────── Projects ─────────────────────────────

  private toResource(p: SupabaseProject): DatabaseResource {
    const ref = p.ref ?? p.id;
    return {
      resourceId: ref,
      name: p.name,
      engine: 'POSTGRESQL',
      status: mapSupabaseStatus(p.status),
      providerState: p.status ?? 'UNKNOWN',
      region: p.region,
      host: p.database?.host ?? `db.${ref}.supabase.co`,
      port: 5432,
      version: p.database?.version,
      createdAt: p.created_at ? new Date(p.created_at) : undefined,
      metadata: { apiUrl: `https://${ref}.supabase.co`, organization: p.organization_slug ?? p.organization_id },
    };
  }

  async createDatabase(request: CreateDatabaseRequest): Promise<DatabaseResource> {
    if (request.engine !== 'POSTGRESQL') throw unsupported(this.code, `Engine ${request.engine}`, 'Supabase provides PostgreSQL projects');
    if (!request.adminPassword) {
      throw new ProviderError('PROVIDER_INVALID_REQUEST', 'A database password is required to create a Supabase project.', { providerCode: this.code, retryable: false });
    }
    const organizationSlug = await this.resolveOrganizationSlug();
    const body: Record<string, unknown> = {
      name: request.name,
      organization_slug: organizationSlug,
      db_pass: request.adminPassword,
      region: request.region,
    };
    if (request.tier) body.desired_instance_size = request.tier;
    const project = await this.api<SupabaseProject>('/projects', { method: 'POST', body });
    // COMING_UP is expected; Cloudbase waits for ACTIVE_HEALTHY before marking the deployment ACTIVE.
    return this.toResource(project);
  }

  async getDatabase(ref: ResourceRef): Promise<DatabaseResource> {
    const project = await this.api<SupabaseProject>(`/projects/${encodeURIComponent(ref.resourceId)}`);
    return this.toResource(project);
  }

  async listDatabases(): Promise<DatabaseResource[]> {
    const projects = await this.api<SupabaseProject[]>('/projects');
    return (projects ?? []).map((p) => this.toResource(p));
  }

  async deleteDatabase(ref: ResourceRef): Promise<void> {
    await this.api(`/projects/${encodeURIComponent(ref.resourceId)}`, { method: 'DELETE' });
  }

  // ───────────────────────────── Connection ─────────────────────────────

  async getConnectionInfo(ref: ResourceRef, options: { includePrivileged?: boolean } = {}): Promise<ConnectionInfo> {
    const project = await this.api<SupabaseProject>(`/projects/${encodeURIComponent(ref.resourceId)}`);
    const projectRef = project.ref ?? project.id;
    const host = project.database?.host ?? `db.${projectRef}.supabase.co`;
    const keys = await this.api<Array<{ name: string; api_key: string; type?: string }>>(`/projects/${encodeURIComponent(ref.resourceId)}/api-keys`);
    const anon = keys.find((k) => k.name === 'anon');
    const service = keys.find((k) => k.name === 'service_role');

    let poolerHost: string | undefined;
    try {
      const pooler = await this.api<Array<{ db_host?: string; connection_string?: string; pool_mode?: string; db_port?: number }>>(
        `/projects/${encodeURIComponent(ref.resourceId)}/config/database/pooler`,
      );
      poolerHost = pooler?.[0]?.db_host;
    } catch {
      // Pooler config is optional; direct connection details are still valid.
    }

    return {
      engine: 'POSTGRESQL',
      host,
      port: 5432,
      database: 'postgres',
      username: 'postgres',
      uri: `postgresql://postgres@${host}:5432/postgres`,
      endpoints: {
        api: `https://${projectRef}.supabase.co`,
        ...(poolerHost ? { pooler: poolerHost } : {}),
        ...(anon ? { anonKey: anon.api_key } : {}),
      },
      privileged: options.includePrivileged && service ? { serviceRoleKey: service.api_key } : undefined,
      notes: [
        'The database password was set at creation and is stored encrypted by Cloudbase; it is never returned here.',
        'The anon key is a public client key. The service role key bypasses Row Level Security and is only returned on explicit request.',
      ],
    };
  }

  // ───────────────────────────── Metrics ─────────────────────────────

  async getMetrics(ref: ResourceRef): Promise<DatabaseMetrics> {
    const health = await this.api<Array<{ name: string; healthy: boolean; status: string; error?: string }>>(
      `/projects/${encodeURIComponent(ref.resourceId)}/health?services=db&services=auth&services=realtime&services=rest&services=storage`,
    );
    return {
      collectedAt: new Date(this.now()),
      source: 'supabase-management-api',
      metrics: (health ?? []).map((h) => ({ name: `service_health_${h.name}`, unit: 'boolean', value: h.healthy ? 1 : 0 })),
      note: 'Supabase exposes service health through the Management API. Resource utilization graphs are available in the Supabase dashboard.',
    };
  }

  // ───────────────────────────── Backups ─────────────────────────────

  async listBackups(ref: ResourceRef): Promise<BackupResource[]> {
    const res = await this.api<{ backups?: Array<{ id?: number | string; is_physical_backup?: boolean; status?: string; inserted_at?: string }>; physical_backup_data?: unknown }>(
      `/projects/${encodeURIComponent(ref.resourceId)}/database/backups`,
    );
    return (res.backups ?? []).map((b, i) => ({
      backupId: String(b.id ?? `${ref.resourceId}-${i}`),
      status: (b.status ?? '').toUpperCase() === 'COMPLETED' ? 'COMPLETED' : (b.status ?? '').toUpperCase() === 'FAILED' ? 'FAILED' : 'PENDING',
      createdAt: b.inserted_at ? new Date(b.inserted_at) : undefined,
      completedAt: (b.status ?? '').toUpperCase() === 'COMPLETED' && b.inserted_at ? new Date(b.inserted_at) : undefined,
    }));
  }

  async createBackup(): Promise<BackupResource> {
    throw unsupported(this.code, 'On-demand backups', 'Supabase manages backups for the project and does not expose on-demand backups through the Management API');
  }

  async getBackup(ref: ResourceRef, backupId: string): Promise<BackupResource> {
    const all = await this.listBackups(ref);
    const found = all.find((b) => b.backupId === backupId);
    if (!found) throw new ProviderError('PROVIDER_NOT_FOUND', 'The backup was not found at the provider.', { providerCode: this.code });
    return found;
  }

  async restoreBackup(): Promise<RestoreResult> {
    throw unsupported(this.code, 'Backup restoration', 'restores must be initiated from the Supabase dashboard');
  }
}
