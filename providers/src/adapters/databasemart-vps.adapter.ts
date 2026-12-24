import { Client as SshClient, type ConnectConfig } from 'ssh2';
import {
  DatabaseEngine,
  DeploymentStatus,
  ProviderCode,
  type ProviderCapabilities,
} from '@cloudbase/shared';
import {
  ProviderError,
  type BackupResource,
  type ConnectionInfo,
  type CreateDatabaseRequest,
  type DatabaseMetrics,
  type DatabaseProvider,
  type DatabaseResource,
  type DatabaseUserRequest,
  type ProviderHealthResult,
  type ResourceRef,
  type RestoreResult,
} from '../interfaces';

export interface DatabaseMartVpsCredentials {
  /** VPS IP address or SSH hostname (e.g. 198.51.100.42 or vps1.databaseorbit.com). */
  host: string;
  /** SSH username (e.g. root or orbit). */
  username: string;
  /** SSH password (from your Database Mart VPS control panel). */
  password?: string;
  /** Optional SSH private key in PEM / OpenSSH format. */
  privateKey?: string;
  /** Optional SSH port (defaults to 22). */
  sshPort?: string;
  /** Optional public hostname shown to customers in connection strings (defaults to host). */
  publicHost?: string;
  /** Optional TCP port range start for customer databases (defaults to 20000). */
  portRangeStart?: string;
  /** Optional TCP port range end for customer databases (defaults to 29999). */
  portRangeEnd?: string;
  /** Optional directory for compressed database backups (defaults to /var/backups/database-orbit). */
  backupDir?: string;
}

export interface SshExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type SshExecFn = (command: string, timeoutMs?: number) => Promise<SshExecResult>;

export const DATABASEMART_VPS_CAPABILITIES: ProviderCapabilities = {
  code: ProviderCode.ORBIT_CLOUD,
  displayName: 'Database Orbit Cloud',
  kind: 'database',
  engines: [DatabaseEngine.POSTGRESQL, DatabaseEngine.MYSQL, DatabaseEngine.MONGODB],
  platformManagedProject: false,
  supportsCreate: true,
  supportsDelete: true,
  supportsUpdate: true,
  supportsMetrics: true,
  supportsManualBackup: true,
  supportsBackupRestore: true,
  supportsPointInTimeRecovery: false,
  supportsDatabaseUsers: true,
  supportsNetworkAccessRules: false,
  supportsCredentialRotation: true,
  supportsAuthIntegration: false,
  supportsRealtime: false,
  supportsObjectStorage: false,
  notes: [
    'Provisions isolated PostgreSQL 16, MySQL 8.0, and MongoDB 7 instances with dedicated persistent volumes, CPU/RAM quotas, and per-instance ports on Database Orbit Cloud.',
    'Includes live resource metrics, on-demand compressed backups, in-place restores, and scoped database user management.',
  ],
};

interface TierResources {
  cpus: string;
  memoryMb: number;
}

const TIER_LIMITS: Record<string, TierResources> = {
  nano: { cpus: '0.5', memoryMb: 512 },
  'daily-test': { cpus: '0.5', memoryMb: 512 },
  'weekly-test': { cpus: '0.5', memoryMb: 512 },
  micro: { cpus: '0.5', memoryMb: 512 },
  starter: { cpus: '1.0', memoryMb: 1024 },
  small: { cpus: '1.0', memoryMb: 1024 },
  growth: { cpus: '2.0', memoryMb: 2048 },
  medium: { cpus: '2.0', memoryMb: 2048 },
  professional: { cpus: '4.0', memoryMb: 4096 },
  large: { cpus: '4.0', memoryMb: 4096 },
  business: { cpus: '6.0', memoryMb: 8192 },
  xlarge: { cpus: '6.0', memoryMb: 8192 },
  default: { cpus: '1.0', memoryMb: 1024 },
};

function resolveTierLimits(tier?: string): TierResources {
  const key = (tier ?? 'default').toLowerCase().trim();
  return TIER_LIMITS[key] ?? TIER_LIMITS.default;
}

/** POSIX-safe single-quote shell escaping to prevent command injection. */
export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function assertSafeIdentifier(value: string, label: string, pattern = /^[a-zA-Z0-9_-]{1,64}$/): string {
  if (!pattern.test(value)) {
    throw new ProviderError('PROVIDER_INVALID_REQUEST', `Invalid ${label}: "${value}".`, {
      providerCode: ProviderCode.ORBIT_CLOUD,
      retryable: false,
    });
  }
  return value;
}

function sanitizeSqlIdentifier(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+/, '').slice(0, 48);
  return clean || 'dbo_db';
}

function toContainerName(name: string, orgId?: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
  const suffix = (orgId ?? Date.now().toString(36)).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-6);
  return assertSafeIdentifier(`dbo-${slug || 'db'}-${suffix}`, 'container name', /^dbo-[a-z0-9-]{2,56}$/);
}

function engineDefaultPort(engine: DatabaseEngine): number {
  if (engine === DatabaseEngine.MYSQL) return 3306;
  if (engine === DatabaseEngine.MONGODB) return 27017;
  return 5432;
}

function engineDockerImage(engine: DatabaseEngine): string {
  if (engine === DatabaseEngine.MYSQL) return 'mysql:8.0';
  if (engine === DatabaseEngine.MONGODB) return 'mongo:7';
  return 'postgres:16-alpine';
}

function parseSizeToBytes(raw: string): number {
  const m = String(raw ?? '').trim().match(/^([\d.]+)\s*([kKmMgGtTbB]i?[bB]?)?$/);
  if (!m) return 0;
  const val = Number(m[1]);
  const unit = (m[2] ?? 'B').toUpperCase();
  if (unit.startsWith('T')) return Math.round(val * 1024 ** 4);
  if (unit.startsWith('G')) return Math.round(val * 1024 ** 3);
  if (unit.startsWith('M')) return Math.round(val * 1024 ** 2);
  if (unit.startsWith('K')) return Math.round(val * 1024);
  return Math.round(val);
}

function mapDockerState(state: string): DeploymentStatus {
  const s = (state ?? '').toLowerCase();
  if (s === 'running') return DeploymentStatus.ACTIVE;
  if (s === 'created' || s === 'restarting') return DeploymentStatus.PROVISIONING;
  if (s === 'paused' || s === 'exited') return DeploymentStatus.SUSPENDED;
  if (s === 'removing') return DeploymentStatus.DELETING;
  if (s === 'dead') return DeploymentStatus.FAILED;
  return DeploymentStatus.PROVISIONING;
}

export class DatabaseMartVpsAdapter implements DatabaseProvider {
  readonly code = ProviderCode.ORBIT_CLOUD;
  readonly capabilities = DATABASEMART_VPS_CAPABILITIES;

  private readonly sshPort: number;
  private readonly publicHost: string;
  private readonly portRangeStart: number;
  private readonly portRangeEnd: number;
  private readonly backupDir: string;
  private readonly execFn: SshExecFn;

  constructor(
    private readonly creds: DatabaseMartVpsCredentials,
    execOverride?: SshExecFn,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (!creds.host?.trim() || !creds.username?.trim()) {
      throw new ProviderError('PROVIDER_UNCONFIGURED', 'Dedicated node host and username are required.', {
        providerCode: this.code,
        retryable: false,
      });
    }
    if (!creds.password?.trim() && !creds.privateKey?.trim()) {
      throw new ProviderError(
        'PROVIDER_UNCONFIGURED',
        'Provide either an SSH password or an SSH privateKey for Database Orbit Cloud.',
        { providerCode: this.code, retryable: false },
      );
    }
    this.sshPort = Math.max(1, Math.min(65535, Number(creds.sshPort) || 22));
    this.publicHost = (creds.publicHost?.trim() || creds.host.trim());
    this.portRangeStart = Math.max(1024, Number(creds.portRangeStart) || 20000);
    this.portRangeEnd = Math.min(65000, Math.max(this.portRangeStart + 50, Number(creds.portRangeEnd) || 29999));
    this.backupDir = (creds.backupDir?.trim() || '/var/backups/database-orbit').replace(/\/+$/, '');
    if (!/^\/[a-zA-Z0-9_./-]+$/.test(this.backupDir)) {
      throw new ProviderError('PROVIDER_INVALID_REQUEST', 'Invalid backupDir path.', {
        providerCode: this.code,
        retryable: false,
      });
    }
    this.execFn = execOverride ?? ((cmd, timeoutMs) => this.runSshCommand(cmd, timeoutMs));
  }

  private runSshCommand(command: string, timeoutMs = 45_000): Promise<SshExecResult> {
    return new Promise((resolve, reject) => {
      const conn = new SshClient();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        conn.end();
        reject(
          new ProviderError('PROVIDER_TIMEOUT', 'SSH command to Database Orbit Cloud node timed out.', {
            providerCode: this.code,
            retryable: true,
          }),
        );
      }, timeoutMs);

      const finish = (err: Error | null, res?: SshExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        conn.end();
        if (err) reject(err);
        else resolve(res!);
      };

      conn.on('error', (err: Error & { level?: string; code?: string }) => {
        const isAuth = err.level === 'client-authentication' || /auth|permission denied/i.test(err.message);
        finish(
          new ProviderError(
            isAuth ? 'PROVIDER_AUTH_FAILED' : 'PROVIDER_UNAVAILABLE',
            isAuth
              ? 'SSH authentication failed on Database Orbit Cloud node. Verify username and password/privateKey.'
              : `Could not reach Database Orbit Cloud node (${this.creds.host}:${this.sshPort}): ${err.message}`,
            { providerCode: this.code, retryable: !isAuth, providerDetail: err.message },
          ),
        );
      });

      conn.on('ready', () => {
        conn.exec(command, (execErr, stream) => {
          if (execErr) {
            finish(
              new ProviderError('PROVIDER_UNAVAILABLE', `Failed to execute command on VPS: ${execErr.message}`, {
                providerCode: this.code,
                retryable: true,
              }),
            );
            return;
          }
          let stdout = '';
          let stderr = '';
          stream.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
          });
          stream.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          stream.on('close', (code: number | null) => {
            finish(null, { code: code ?? 0, stdout: stdout.trim(), stderr: stderr.trim() });
          });
        });
      });

      const cfg: ConnectConfig = {
        host: this.creds.host.trim(),
        port: this.sshPort,
        username: this.creds.username.trim(),
        readyTimeout: 15_000,
        keepaliveInterval: 10_000,
        ...(this.creds.privateKey?.trim()
          ? { privateKey: this.creds.privateKey.replace(/\\n/g, '\n') }
          : { password: this.creds.password }),
      };

      conn.connect(cfg);
    });
  }

  private async runOrThrow(command: string, errorContext: string, timeoutMs = 60_000): Promise<string> {
    const res = await this.execFn(command, timeoutMs);
    if (res.code !== 0) {
      const detail = res.stderr || res.stdout || `Exit code ${res.code}`;
      const notFound = /no such (container|object)/i.test(detail);
      throw new ProviderError(
        notFound ? 'PROVIDER_NOT_FOUND' : 'PROVIDER_UNKNOWN',
        `${errorContext}: ${detail.slice(0, 300)}`,
        { providerCode: this.code, retryable: !notFound, providerDetail: detail },
      );
    }
    return res.stdout;
  }

  async testConnection(): Promise<ProviderHealthResult> {
    const start = this.now();
    try {
      const out = await this.runOrThrow(
        `docker info --format '{{.ServerVersion}}|{{.NCPU}}|{{.MemTotal}}|{{.ContainersRunning}}' && df -BG --output=avail / | tail -1`,
        'Docker check failed on dedicated server (run the bootstrap script first)',
        15_000,
      );
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const [dockerVersion, ncpu, memBytes, running] = (lines[0] ?? '').split('|');
      const freeDisk = lines[1] ?? 'unknown';
      const memGb = memBytes ? (Number(memBytes) / 1024 ** 3).toFixed(1) : '?';
      return {
        status: 'HEALTHY',
        latencyMs: this.now() - start,
        message: `Connected to Database Orbit Cloud (${this.publicHost}) · Docker ${dockerVersion || 'ready'} · ${ncpu || '?'} CPU / ${memGb} GB RAM / ${freeDisk} free disk · ${running || '0'} active containers`,
        checkedAt: new Date(this.now()),
      };
    } catch (err) {
      return {
        status: 'OUTAGE',
        latencyMs: this.now() - start,
        message: (err as Error).message,
        checkedAt: new Date(this.now()),
      };
    }
  }

  private async allocateFreePort(): Promise<number> {
    const out = await this.execFn(
      `docker ps -a --format '{{.Ports}}' ; ss -tlnH 2>/dev/null || netstat -tln 2>/dev/null || true`,
      15_000,
    );
    const used = new Set<number>();
    const matches = out.stdout.matchAll(/:(\d{4,5})(?:->|\s|$)/g);
    for (const m of matches) {
      const p = Number(m[1]);
      if (p >= this.portRangeStart && p <= this.portRangeEnd) used.add(p);
    }
    for (let port = this.portRangeStart; port <= this.portRangeEnd; port++) {
      if (!used.has(port)) return port;
    }
    throw new ProviderError('PROVIDER_QUOTA_EXCEEDED', 'No free database ports available on this VPS node.', {
      providerCode: this.code,
      retryable: false,
    });
  }

  async createDatabase(request: CreateDatabaseRequest): Promise<DatabaseResource> {
    const containerName = toContainerName(request.name, request.organizationId);
    const volumeName = `${containerName}-data`;
    const dbName = sanitizeSqlIdentifier(request.name);
    const username = sanitizeSqlIdentifier(request.adminUsername || 'dbo_admin');
    const password = request.adminPassword || `Dbo!${Date.now().toString(36)}9a`;
    const limits = resolveTierLimits(request.tier);
    const hostPort = await this.allocateFreePort();
    const internalPort = engineDefaultPort(request.engine);
    const image = engineDockerImage(request.engine);

    const envFlags: string[] = [];
    if (request.engine === DatabaseEngine.POSTGRESQL) {
      envFlags.push(
        `-e POSTGRES_USER=${shellQuote(username)}`,
        `-e POSTGRES_PASSWORD=${shellQuote(password)}`,
        `-e POSTGRES_DB=${shellQuote(dbName)}`,
      );
    } else if (request.engine === DatabaseEngine.MYSQL) {
      envFlags.push(
        `-e MYSQL_ROOT_PASSWORD=${shellQuote(password)}`,
        `-e MYSQL_USER=${shellQuote(username)}`,
        `-e MYSQL_PASSWORD=${shellQuote(password)}`,
        `-e MYSQL_DATABASE=${shellQuote(dbName)}`,
      );
    } else if (request.engine === DatabaseEngine.MONGODB) {
      envFlags.push(
        `-e MONGO_INITDB_ROOT_USERNAME=${shellQuote(username)}`,
        `-e MONGO_INITDB_ROOT_PASSWORD=${shellQuote(password)}`,
        `-e MONGO_INITDB_DATABASE=${shellQuote(dbName)}`,
      );
    }

    const mountTarget =
      request.engine === DatabaseEngine.MYSQL
        ? '/var/lib/mysql'
        : request.engine === DatabaseEngine.MONGODB
          ? '/data/db'
          : '/var/lib/postgresql/data';

    const labels = [
      '--label dbo.managed=true',
      `--label dbo.name=${shellQuote(request.name)}`,
      `--label dbo.engine=${shellQuote(request.engine)}`,
      `--label dbo.region=${shellQuote(request.region)}`,
      `--label dbo.tier=${shellQuote(request.tier || 'starter')}`,
      `--label dbo.port=${hostPort}`,
      `--label dbo.db=${shellQuote(dbName)}`,
      `--label dbo.user=${shellQuote(username)}`,
      ...(request.organizationId ? [`--label dbo.org=${shellQuote(request.organizationId)}`] : []),
      ...(request.storageGb ? [`--label dbo.storage_gb=${Math.round(request.storageGb)}`] : []),
    ];

    const runCmd = [
      `docker volume create ${shellQuote(volumeName)} >/dev/null`,
      `docker run -d --name ${shellQuote(containerName)} --restart unless-stopped`,
      `--cpus=${shellQuote(limits.cpus)} --memory=${limits.memoryMb}m`,
      `-p ${hostPort}:${internalPort}`,
      `-v ${shellQuote(`${volumeName}:${mountTarget}`)}`,
      ...labels,
      ...envFlags,
      shellQuote(image),
    ].join(' ');

    await this.runOrThrow(runCmd, `Failed to launch ${request.engine} container on Database Orbit Cloud`, 120_000);

    // Confirm real database engine readiness inside the container (up to 35s)
    const readinessCmd =
      request.engine === DatabaseEngine.POSTGRESQL
        ? `for i in $(seq 1 25); do docker exec ${shellQuote(containerName)} pg_isready -U ${shellQuote(username)} -d ${shellQuote(dbName)} >/dev/null 2>&1 && echo READY && exit 0; sleep 1; done; echo STARTING`
        : request.engine === DatabaseEngine.MYSQL
          ? `for i in $(seq 1 35); do docker exec ${shellQuote(containerName)} mysqladmin ping -h 127.0.0.1 --silent >/dev/null 2>&1 && echo READY && exit 0; sleep 1; done; echo STARTING`
          : `for i in $(seq 1 25); do docker exec ${shellQuote(containerName)} mongosh --quiet --eval "db.adminCommand('ping').ok" >/dev/null 2>&1 && echo READY && exit 0; sleep 1; done; echo STARTING`;

    const readyOut = await this.execFn(readinessCmd, 45_000).catch(() => ({ code: 0, stdout: 'STARTING', stderr: '' }));
    const isReady = readyOut.stdout.includes('READY');

    return {
      resourceId: containerName,
      name: request.name,
      engine: request.engine,
      status: isReady ? DeploymentStatus.ACTIVE : DeploymentStatus.PROVISIONING,
      providerState: isReady ? 'running' : 'starting',
      region: request.region,
      tier: request.tier || 'starter',
      storageGb: request.storageGb ?? 10,
      host: this.publicHost,
      port: hostPort,
      version: image,
      createdAt: new Date(this.now()),
      metadata: {
        containerName,
        volumeName,
        databaseName: dbName,
        cpus: limits.cpus,
        memoryMb: limits.memoryMb,
      },
    };
  }

  private async inspectContainer(resourceId: string): Promise<{
    name: string;
    state: string;
    engine: DatabaseEngine;
    region: string;
    tier: string;
    port: number;
    dbName: string;
    username: string;
    storageGb?: number;
    image: string;
    createdAt?: Date;
  }> {
    const cid = assertSafeIdentifier(resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const out = await this.runOrThrow(
      `docker inspect --format '{{json .}}' ${shellQuote(cid)}`,
      `Could not inspect container ${cid}`,
      15_000,
    );
    const parsed = JSON.parse(out) as {
      State?: { Status?: string };
      Config?: { Image?: string; Labels?: Record<string, string> };
      Created?: string;
    };
    const labels = parsed.Config?.Labels ?? {};
    const engRaw = (labels['dbo.engine'] || 'POSTGRESQL').toUpperCase();
    const engine =
      engRaw === 'MYSQL'
        ? DatabaseEngine.MYSQL
        : engRaw === 'MONGODB'
          ? DatabaseEngine.MONGODB
          : DatabaseEngine.POSTGRESQL;
    return {
      name: labels['dbo.name'] || cid,
      state: parsed.State?.Status ?? 'unknown',
      engine,
      region: labels['dbo.region'] || 'us-central',
      tier: labels['dbo.tier'] || 'starter',
      port: Number(labels['dbo.port']) || engineDefaultPort(engine),
      dbName: labels['dbo.db'] || sanitizeSqlIdentifier(labels['dbo.name'] || cid),
      username: labels['dbo.user'] || 'dbo_admin',
      storageGb: labels['dbo.storage_gb'] ? Number(labels['dbo.storage_gb']) : undefined,
      image: parsed.Config?.Image || engineDockerImage(engine),
      createdAt: parsed.Created ? new Date(parsed.Created) : undefined,
    };
  }

  async getDatabase(ref: ResourceRef): Promise<DatabaseResource> {
    const info = await this.inspectContainer(ref.resourceId);
    let status = mapDockerState(info.state);

    // If Docker reports running, confirm database process responds
    if (status === DeploymentStatus.ACTIVE) {
      const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
      const pingCmd =
        info.engine === DatabaseEngine.POSTGRESQL
          ? `docker exec ${shellQuote(cid)} pg_isready -U ${shellQuote(info.username)} >/dev/null 2>&1 && echo OK || echo BOOTING`
          : info.engine === DatabaseEngine.MYSQL
            ? `docker exec ${shellQuote(cid)} mysqladmin ping -h 127.0.0.1 --silent >/dev/null 2>&1 && echo OK || echo BOOTING`
            : `docker exec ${shellQuote(cid)} mongosh --quiet --eval "db.adminCommand('ping').ok" >/dev/null 2>&1 && echo OK || echo BOOTING`;
      const ping = await this.execFn(pingCmd, 10_000).catch(() => ({ code: 0, stdout: 'OK', stderr: '' }));
      if (!ping.stdout.includes('OK')) {
        status = DeploymentStatus.PROVISIONING;
      }
    }

    return {
      resourceId: ref.resourceId,
      name: info.name,
      engine: info.engine,
      status,
      providerState: info.state,
      region: info.region,
      tier: info.tier,
      storageGb: info.storageGb,
      host: this.publicHost,
      port: info.port,
      version: info.image,
      createdAt: info.createdAt,
    };
  }

  async listDatabases(): Promise<DatabaseResource[]> {
    const out = await this.execFn(
      `docker ps -a --filter label=dbo.managed=true --format '{{.Names}}'`,
      15_000,
    );
    if (out.code !== 0 || !out.stdout) return [];
    const names = out.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const items: DatabaseResource[] = [];
    for (const cid of names) {
      try {
        items.push(await this.getDatabase({ resourceId: cid }));
      } catch {
        // Ignore vanished containers during listing
      }
    }
    return items;
  }

  async updateDatabase(
    ref: ResourceRef,
    changes: { tier?: string; storageGb?: number; backupRetentionDays?: number },
  ): Promise<DatabaseResource> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    if (changes.tier) {
      const limits = resolveTierLimits(changes.tier);
      await this.runOrThrow(
        `docker update --cpus=${shellQuote(limits.cpus)} --memory=${limits.memoryMb}m --memory-swap=${limits.memoryMb * 2}m ${shellQuote(cid)}`,
        `Failed to resize ${cid} on Database Orbit Cloud`,
        20_000,
      );
    }
    return this.getDatabase(ref);
  }

  async deleteDatabase(ref: ResourceRef): Promise<void> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const vol = `${cid}-data`;
    await this.execFn(
      `docker rm -f ${shellQuote(cid)} >/dev/null 2>&1 || true; docker volume rm -f ${shellQuote(vol)} >/dev/null 2>&1 || true`,
      30_000,
    );
  }

  async getMetrics(ref: ResourceRef): Promise<DatabaseMetrics> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const out = await this.runOrThrow(
      `docker stats --no-stream --format '{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}|{{.NetIO}}|{{.BlockIO}}|{{.PIDs}}' ${shellQuote(cid)}`,
      `Failed to read live metrics for ${cid}`,
      15_000,
    );
    const [cpuStr, memUsage, memPercStr, , , pidsStr] = out.split('|');
    const cpuVal = Number(String(cpuStr ?? '0').replace('%', '')) || 0;
    const memPercVal = Number(String(memPercStr ?? '0').replace('%', '')) || 0;
    const memUsedPart = String(memUsage ?? '0B').split('/')[0]?.trim() ?? '0B';
    const memUsedMb = Math.round((parseSizeToBytes(memUsedPart) / 1024 ** 2) * 100) / 100;
    const pids = Number(pidsStr) || 0;

    // Volume disk usage
    const vol = `${cid}-data`;
    const diskOut = await this.execFn(
      `docker system df -v --format '{{.Volumes}}' 2>/dev/null >/dev/null; du -sb /var/lib/docker/volumes/${shellQuote(vol)}/_data 2>/dev/null | awk '{print $1}' || echo 0`,
      10_000,
    ).catch(() => ({ code: 0, stdout: '0', stderr: '' }));
    const storageUsedBytes = Number(diskOut.stdout.trim()) || 0;

    const collectedAt = new Date(this.now());
    return {
      collectedAt,
      source: 'Database Orbit Cloud (Live Telemetry)',
      storageUsedBytes,
      metrics: [
        { name: 'cpu_utilization', unit: 'percent', value: cpuVal, timestamp: collectedAt },
        { name: 'memory_used', unit: 'MB', value: memUsedMb, timestamp: collectedAt },
        { name: 'memory_utilization', unit: 'percent', value: memPercVal, timestamp: collectedAt },
        { name: 'active_processes', unit: 'count', value: pids, timestamp: collectedAt },
        { name: 'storage_used', unit: 'MB', value: Math.round((storageUsedBytes / 1024 ** 2) * 100) / 100, timestamp: collectedAt },
      ],
    };
  }

  async getConnectionInfo(ref: ResourceRef): Promise<ConnectionInfo> {
    const info = await this.inspectContainer(ref.resourceId);
    const uri =
      info.engine === DatabaseEngine.MYSQL
        ? `mysql://${info.username}:<PASSWORD>@${this.publicHost}:${info.port}/${info.dbName}`
        : info.engine === DatabaseEngine.MONGODB
          ? `mongodb://${info.username}:<PASSWORD>@${this.publicHost}:${info.port}/${info.dbName}?authSource=admin`
          : `postgresql://${info.username}:<PASSWORD>@${this.publicHost}:${info.port}/${info.dbName}`;

    return {
      engine: info.engine,
      host: this.publicHost,
      port: info.port,
      database: info.dbName,
      username: info.username,
      uri,
      notes: [
        'Replace <PASSWORD> with your instance credentials (or click Reveal Password in the Connect modal).',
        `Hosted on dedicated Database Orbit Cloud infrastructure (${info.region}).`,
      ],
    };
  }

  async createBackup(ref: ResourceRef, options?: { description?: string; retentionDays?: number }): Promise<BackupResource> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const info = await this.inspectContainer(cid);
    const backupId = `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const dir = `${this.backupDir}/${cid}`;
    const file = `${dir}/${backupId}.gz`;

    const dumpCmd =
      info.engine === DatabaseEngine.POSTGRESQL
        ? `mkdir -p ${shellQuote(dir)} && docker exec ${shellQuote(cid)} sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' | gzip > ${shellQuote(file)} && stat -c '%s' ${shellQuote(file)}`
        : info.engine === DatabaseEngine.MYSQL
          ? `mkdir -p ${shellQuote(dir)} && docker exec ${shellQuote(cid)} sh -c 'mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" --single-transaction "$MYSQL_DATABASE"' | gzip > ${shellQuote(file)} && stat -c '%s' ${shellQuote(file)}`
          : `mkdir -p ${shellQuote(dir)} && docker exec ${shellQuote(cid)} sh -c 'mongodump --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive --gzip' > ${shellQuote(file)} && stat -c '%s' ${shellQuote(file)}`;

    const sizeOut = await this.runOrThrow(dumpCmd, `Failed to create backup for ${cid}`, 120_000);
    const sizeBytes = Number(sizeOut.trim()) || 0;
    const nowDate = new Date(this.now());

    return {
      backupId,
      status: 'COMPLETED',
      sizeBytes,
      createdAt: nowDate,
      completedAt: nowDate,
      expiresAt: options?.retentionDays ? new Date(this.now() + options.retentionDays * 86_400_000) : undefined,
      description: options?.description,
    };
  }

  async getBackup(ref: ResourceRef, backupId: string): Promise<BackupResource> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const bid = assertSafeIdentifier(backupId, 'backup id', /^[a-zA-Z0-9_-]{3,64}$/);
    const file = `${this.backupDir}/${cid}/${bid}.gz`;
    const out = await this.runOrThrow(`stat -c '%s|%Y' ${shellQuote(file)}`, `Backup ${bid} not found`, 10_000);
    const [sizeStr, mtimeStr] = out.split('|');
    const ts = mtimeStr ? new Date(Number(mtimeStr) * 1000) : new Date(this.now());
    return {
      backupId: bid,
      status: 'COMPLETED',
      sizeBytes: Number(sizeStr) || 0,
      createdAt: ts,
      completedAt: ts,
    };
  }

  async listBackups(ref: ResourceRef): Promise<BackupResource[]> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const dir = `${this.backupDir}/${cid}`;
    const out = await this.execFn(
      `if [ -d ${shellQuote(dir)} ]; then for f in ${shellQuote(dir)}/*.gz; do [ -f "$f" ] && stat -c '%n|%s|%Y' "$f"; done; fi`,
      15_000,
    );
    if (out.code !== 0 || !out.stdout) return [];
    return out.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [filepath, sizeStr, mtimeStr] = line.split('|');
        const fname = (filepath ?? '').split('/').pop() ?? '';
        const backupId = fname.replace(/\.gz$/, '');
        const ts = mtimeStr ? new Date(Number(mtimeStr) * 1000) : new Date(this.now());
        return {
          backupId,
          status: 'COMPLETED' as const,
          sizeBytes: Number(sizeStr) || 0,
          createdAt: ts,
          completedAt: ts,
        };
      })
      .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
  }

  async restoreBackup(ref: ResourceRef, backupId: string): Promise<RestoreResult> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const bid = assertSafeIdentifier(backupId, 'backup id', /^[a-zA-Z0-9_-]{3,64}$/);
    const info = await this.inspectContainer(cid);
    const file = `${this.backupDir}/${cid}/${bid}.gz`;

    const restoreCmd =
      info.engine === DatabaseEngine.POSTGRESQL
        ? `gunzip -c ${shellQuote(file)} | docker exec -i ${shellQuote(cid)} sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`
        : info.engine === DatabaseEngine.MYSQL
          ? `gunzip -c ${shellQuote(file)} | docker exec -i ${shellQuote(cid)} sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"'`
          : `docker exec -i ${shellQuote(cid)} sh -c 'mongorestore --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive --gzip --drop' < ${shellQuote(file)}`;

    await this.runOrThrow(restoreCmd, `Failed to restore backup ${bid} into ${cid}`, 180_000);
    return {
      restoreId: `rst_${Date.now().toString(36)}`,
      status: 'COMPLETED',
      targetResourceId: cid,
    };
  }

  async createDatabaseUser(ref: ResourceRef, request: DatabaseUserRequest): Promise<{ username: string }> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const uname = assertSafeIdentifier(request.username, 'database username', /^[a-zA-Z0-9_]{2,48}$/);
    const info = await this.inspectContainer(cid);
    const safePwSql = request.password.replace(/'/g, "''");

    const cmd =
      info.engine === DatabaseEngine.POSTGRESQL
        ? `docker exec -e NEW_PW=${shellQuote(safePwSql)} ${shellQuote(cid)} sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "CREATE ROLE ${uname} WITH LOGIN PASSWORD '\''$NEW_PW'\''; GRANT ALL PRIVILEGES ON DATABASE ${info.dbName} TO ${uname};"'`
        : info.engine === DatabaseEngine.MYSQL
          ? `docker exec -e NEW_PW=${shellQuote(safePwSql)} ${shellQuote(cid)} sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" -e "CREATE USER IF NOT EXISTS '\''${uname}'\''@'\''%'\'' IDENTIFIED BY '\''$NEW_PW'\''; GRANT ALL PRIVILEGES ON ${info.dbName}.* TO '\''${uname}'\''@'\''%'\''; FLUSH PRIVILEGES;"'`
          : `docker exec -e NEW_PW=${shellQuote(request.password)} ${shellQuote(cid)} sh -c 'mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin "$MONGO_INITDB_DATABASE" --eval "db.createUser({user: \"${uname}\", pwd: process.env.NEW_PW, roles: [{role: \"readWrite\", db: \"${info.dbName}\"}]})"'`;

    await this.runOrThrow(cmd, `Failed to create database user ${uname}`, 20_000);
    return { username: uname };
  }

  async rotateDatabaseUserPassword(ref: ResourceRef, username: string, newPassword: string): Promise<void> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const uname = assertSafeIdentifier(username, 'database username', /^[a-zA-Z0-9_]{2,48}$/);
    const info = await this.inspectContainer(cid);
    const safePwSql = newPassword.replace(/'/g, "''");

    const cmd =
      info.engine === DatabaseEngine.POSTGRESQL
        ? `docker exec -e NEW_PW=${shellQuote(safePwSql)} ${shellQuote(cid)} sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER USER ${uname} WITH PASSWORD '\''$NEW_PW'\'';"'`
        : info.engine === DatabaseEngine.MYSQL
          ? `docker exec -e NEW_PW=${shellQuote(safePwSql)} ${shellQuote(cid)} sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" -e "ALTER USER '\''${uname}'\''@'\''%'\'' IDENTIFIED BY '\''$NEW_PW'\''; FLUSH PRIVILEGES;"'`
          : `docker exec -e NEW_PW=${shellQuote(newPassword)} ${shellQuote(cid)} sh -c 'mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin "$MONGO_INITDB_DATABASE" --eval "db.changeUserPassword(\"${uname}\", process.env.NEW_PW)"'`;

    await this.runOrThrow(cmd, `Failed to rotate password for ${uname}`, 20_000);
  }

  async deleteDatabaseUser(ref: ResourceRef, username: string): Promise<void> {
    const cid = assertSafeIdentifier(ref.resourceId, 'container id', /^dbo-[a-z0-9-]{2,60}$/);
    const uname = assertSafeIdentifier(username, 'database username', /^[a-zA-Z0-9_]{2,48}$/);
    const info = await this.inspectContainer(cid);

    const cmd =
      info.engine === DatabaseEngine.POSTGRESQL
        ? `docker exec ${shellQuote(cid)} sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DROP ROLE IF EXISTS ${uname};"'`
        : info.engine === DatabaseEngine.MYSQL
          ? `docker exec ${shellQuote(cid)} sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" -e "DROP USER IF EXISTS '\''${uname}'\''@'\''%'\''; FLUSH PRIVILEGES;"'`
          : `docker exec ${shellQuote(cid)} sh -c 'mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin "$MONGO_INITDB_DATABASE" --eval "db.dropUser(\"${uname}\")"'`;

    await this.runOrThrow(cmd, `Failed to delete database user ${uname}`, 20_000);
  }
}
