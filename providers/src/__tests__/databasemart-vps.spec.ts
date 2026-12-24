import { DatabaseEngine, DeploymentStatus } from '@cloudbase/shared';
import {
  DatabaseMartVpsAdapter,
  ProviderError,
  shellQuote,
  type SshExecFn,
  type SshExecResult,
} from '../index';

function createMockExec(handlers: Array<{ match: RegExp; result: Partial<SshExecResult> }>) {
  const calls: string[] = [];
  const fn: SshExecFn = async (command) => {
    calls.push(command);
    const hit = handlers.find((h) => h.match.test(command));
    return {
      code: hit?.result.code ?? 0,
      stdout: hit?.result.stdout ?? '',
      stderr: hit?.result.stderr ?? '',
    };
  };
  return { fn, calls };
}

describe('DatabaseMartVpsAdapter', () => {
  const baseCreds = {
    host: '203.0.113.10',
    username: 'root',
    password: 'test-vps-password',
    publicHost: 'us1.db.databaseorbit.com',
  };

  it('safely shell-quotes untrusted input against command injection', () => {
    expect(shellQuote("abc'$(rm -rf /);echo")).toBe("'abc'\\''$(rm -rf /);echo'");
  });

  it('validates required credentials and backupDir on construction', () => {
    expect(() => new DatabaseMartVpsAdapter({ host: '', username: 'root', password: 'pw' })).toThrow(ProviderError);
    expect(() => new DatabaseMartVpsAdapter({ host: '1.2.3.4', username: 'root' })).toThrow(/password or an SSH privateKey/);
    expect(() => new DatabaseMartVpsAdapter({ ...baseCreds, backupDir: '../etc' })).toThrow(/Invalid backupDir/);
  });

  it('reports HEALTHY on testConnection when Docker responds with host telemetry', async () => {
    const { fn } = createMockExec([
      { match: /docker info/, result: { stdout: '27.3.1|8|17179869184|3\n120G' } },
    ]);
    const adapter = new DatabaseMartVpsAdapter(baseCreds, fn, () => 1700000000000);
    const health = await adapter.testConnection();
    expect(health.status).toBe('HEALTHY');
    expect(health.message).toContain('us1.db.databaseorbit.com');
    expect(health.message).toContain('Docker 27.3.1');
    expect(health.message).toContain('8 CPU');
    expect(health.message).toContain('120G free disk');
  });

  it('reports OUTAGE when Docker is unavailable on the VPS', async () => {
    const { fn } = createMockExec([
      { match: /docker info/, result: { code: 127, stderr: 'docker: command not found' } },
    ]);
    const adapter = new DatabaseMartVpsAdapter(baseCreds, fn);
    const health = await adapter.testConnection();
    expect(health.status).toBe('OUTAGE');
    expect(health.message).toContain('docker: command not found');
  });

  it('provisions PostgreSQL 16 with free-port allocation, tier caps, and readiness verification', async () => {
    const { fn, calls } = createMockExec([
      { match: /docker ps -a --format/, result: { stdout: '0.0.0.0:20000->5432/tcp\n0.0.0.0:20001->3306/tcp' } },
      { match: /docker run -d/, result: { stdout: 'container_id_123' } },
      { match: /pg_isready/, result: { stdout: 'READY' } },
    ]);
    const adapter = new DatabaseMartVpsAdapter(baseCreds, fn, () => 1700000000000);
    const db = await adapter.createDatabase({
      name: 'prod-pg',
      engine: DatabaseEngine.POSTGRESQL,
      region: 'us-central',
      tier: 'growth',
      storageGb: 50,
      adminUsername: 'orbit_admin',
      adminPassword: "P@ss'word123",
      organizationId: 'org_abc123',
    });

    expect(db.status).toBe(DeploymentStatus.ACTIVE);
    expect(db.host).toBe('us1.db.databaseorbit.com');
    expect(db.port).toBe(20002);
    expect(db.resourceId).toMatch(/^dbo-prod-pg-/);

    const runCmd = calls.find((c) => c.includes('docker run -d'))!;
    expect(runCmd).toContain('--cpus=\'2.0\'');
    expect(runCmd).toContain('--memory=2048m');
    expect(runCmd).toContain('-p 20002:5432');
    expect(runCmd).toContain("'postgres:16-alpine'");
    expect(runCmd).toContain(`POSTGRES_PASSWORD='P@ss'\\''word123'`);
  });

  it('provisions MySQL 8.0 and MongoDB 7 containers with proper images and internal ports', async () => {
    const { fn, calls } = createMockExec([
      { match: /docker ps -a --format/, result: { stdout: '' } },
      { match: /docker run -d/, result: { stdout: 'cid' } },
      { match: /mysqladmin ping|mongosh/, result: { stdout: 'READY' } },
    ]);
    const adapter = new DatabaseMartVpsAdapter(baseCreds, fn);

    const mysqlDb = await adapter.createDatabase({
      name: 'shop-mysql',
      engine: DatabaseEngine.MYSQL,
      region: 'us-central',
      tier: 'starter',
      adminUsername: 'orbit_admin',
      adminPassword: 'SecretPassword1!',
      organizationId: 'org1',
    });
    expect(mysqlDb.engine).toBe(DatabaseEngine.MYSQL);
    expect(mysqlDb.port).toBe(20000);
    expect(calls.some((c) => c.includes('-p 20000:3306') && c.includes("'mysql:8.0'"))).toBe(true);

    const mongoDb = await adapter.createDatabase({
      name: 'events-mongo',
      engine: DatabaseEngine.MONGODB,
      region: 'us-central',
      tier: 'daily-test',
      adminUsername: 'orbit_admin',
      adminPassword: 'SecretPassword1!',
      organizationId: 'org2',
    });
    expect(mongoDb.engine).toBe(DatabaseEngine.MONGODB);
    expect(calls.some((c) => c.includes('-p 20000:27017') && c.includes("'mongo:7'"))).toBe(true);
  });

  it('inspects container and returns engine-specific connection info and live metrics', async () => {
    const inspectJson = JSON.stringify({
      State: { Status: 'running' },
      Created: '2026-12-24T10:00:00.000Z',
      Config: {
        Image: 'postgres:16-alpine',
        Labels: {
          'dbo.name': 'prod-pg',
          'dbo.engine': 'POSTGRESQL',
          'dbo.region': 'us-central',
          'dbo.tier': 'starter',
          'dbo.port': '20005',
          'dbo.db': 'prod_pg',
          'dbo.user': 'orbit_admin',
          'dbo.storage_gb': '20',
        },
      },
    });
    const { fn } = createMockExec([
      { match: /docker inspect/, result: { stdout: inspectJson } },
      { match: /pg_isready/, result: { stdout: 'OK' } },
      { match: /docker stats/, result: { stdout: '4.25%|128MiB / 1GiB|12.50%|1.2MB / 800kB|0B / 0B|14' } },
      { match: /du -sb/, result: { stdout: '52428800' } },
    ]);
    const adapter = new DatabaseMartVpsAdapter(baseCreds, fn, () => 1700000000000);

    const db = await adapter.getDatabase({ resourceId: 'dbo-prod-pg-abc123' });
    expect(db.status).toBe(DeploymentStatus.ACTIVE);
    expect(db.port).toBe(20005);

    const conn = await adapter.getConnectionInfo({ resourceId: 'dbo-prod-pg-abc123' });
    expect(conn.uri).toBe('postgresql://orbit_admin:<PASSWORD>@us1.db.databaseorbit.com:20005/prod_pg');
    expect(conn.host).toBe('us1.db.databaseorbit.com');
    expect(conn.port).toBe(20005);

    const metrics = await adapter.getMetrics({ resourceId: 'dbo-prod-pg-abc123' });
    expect(metrics.storageUsedBytes).toBe(52428800);
    expect(metrics.metrics.find((m) => m.name === 'cpu_utilization')?.value).toBe(4.25);
    expect(metrics.metrics.find((m) => m.name === 'memory_used')?.value).toBe(128);
    expect(metrics.metrics.find((m) => m.name === 'active_processes')?.value).toBe(14);
  });

  it('creates and restores compressed backups, manages users, resizes, and deletes containers', async () => {
    const inspectJson = JSON.stringify({
      State: { Status: 'running' },
      Config: {
        Image: 'postgres:16-alpine',
        Labels: {
          'dbo.name': 'prod-pg',
          'dbo.engine': 'POSTGRESQL',
          'dbo.region': 'us-central',
          'dbo.tier': 'starter',
          'dbo.port': '20005',
          'dbo.db': 'prod_pg',
          'dbo.user': 'orbit_admin',
        },
      },
    });
    const { fn, calls } = createMockExec([
      { match: /docker inspect/, result: { stdout: inspectJson } },
      { match: /pg_dump/, result: { stdout: '4096' } },
      { match: /gunzip -c/, result: { stdout: '' } },
      { match: /CREATE ROLE|ALTER USER|DROP ROLE/, result: { stdout: '' } },
      { match: /docker update/, result: { stdout: '' } },
      { match: /pg_isready/, result: { stdout: 'OK' } },
      { match: /docker rm -f/, result: { stdout: '' } },
    ]);
    const adapter = new DatabaseMartVpsAdapter(baseCreds, fn, () => 1700000000000);
    const ref = { resourceId: 'dbo-prod-pg-abc123' };

    const bk = await adapter.createBackup(ref, { description: 'nightly', retentionDays: 7 });
    expect(bk.status).toBe('COMPLETED');
    expect(bk.sizeBytes).toBe(4096);

    const rst = await adapter.restoreBackup(ref, bk.backupId);
    expect(rst.status).toBe('COMPLETED');

    await adapter.createDatabaseUser(ref, { username: 'app_user', password: 'AppPassword!1' });
    await adapter.rotateDatabaseUserPassword(ref, 'app_user', 'NewPassword!2');
    await adapter.deleteDatabaseUser(ref, 'app_user');

    await adapter.updateDatabase(ref, { tier: 'professional' });
    expect(calls.some((c) => c.includes("docker update --cpus='4.0' --memory=4096m"))).toBe(true);

    await adapter.deleteDatabase(ref);
    expect(calls.some((c) => c.includes('docker rm -f') && c.includes('docker volume rm -f'))).toBe(true);
  });
});
