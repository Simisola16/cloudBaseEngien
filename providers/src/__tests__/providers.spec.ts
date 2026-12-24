import { mockClient } from 'aws-sdk-client-mock';
import {
  RDSClient,
  CreateDBInstanceCommand,
  DescribeDBInstancesCommand,
  DeleteDBInstanceCommand,
  CreateDBSnapshotCommand,
  DescribeDBSnapshotsCommand,
  RestoreDBInstanceFromDBSnapshotCommand,
} from '@aws-sdk/client-rds';
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import {
  S3Client,
  CreateBucketCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  ProviderError,
  createDefaultRegistry,
  MongoAtlasAdapter,
  SupabaseAdapter,
  AwsRdsAdapter,
  CloudflareR2Adapter,
  mapAtlasState,
  mapSupabaseStatus,
  mapRdsStatus,
  translateHttpError,
  type FetchLike,
} from '../index';

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

function fakeFetch(routes: Array<{ match: RegExp | ((c: Call) => boolean); status?: number; body?: unknown }>) {
  const calls: Call[] = [];
  const impl: FetchLike = async (url, init) => {
    const call: Call = { url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body };
    calls.push(call);
    const route = routes.find((r) => (typeof r.match === 'function' ? r.match(call) : r.match.test(`${call.method} ${call.url}`)));
    const status = route?.status ?? (route ? 200 : 404);
    const payload = route ? route.body : { detail: 'no route' };
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      headers: { get: () => null },
      text: async () => (payload === undefined ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload)),
    };
  };
  return { impl, calls };
}

describe('state mappings', () => {
  it('maps Atlas states, never treating unknown states as ACTIVE', () => {
    expect(mapAtlasState('IDLE')).toBe('ACTIVE');
    expect(mapAtlasState('CREATING')).toBe('PROVISIONING');
    expect(mapAtlasState('UPDATING')).toBe('UPDATING');
    expect(mapAtlasState('DELETING')).toBe('DELETING');
    expect(mapAtlasState('SOMETHING_NEW')).toBe('PROVISIONING');
  });
  it('maps Supabase statuses', () => {
    expect(mapSupabaseStatus('COMING_UP')).toBe('PROVISIONING');
    expect(mapSupabaseStatus('ACTIVE_HEALTHY')).toBe('ACTIVE');
    expect(mapSupabaseStatus('INACTIVE')).toBe('SUSPENDED');
    expect(mapSupabaseStatus('INIT_FAILED')).toBe('FAILED');
  });
  it('maps RDS statuses', () => {
    expect(mapRdsStatus('available')).toBe('ACTIVE');
    expect(mapRdsStatus('creating')).toBe('PROVISIONING');
    expect(mapRdsStatus('modifying')).toBe('UPDATING');
    expect(mapRdsStatus('deleting')).toBe('DELETING');
    expect(mapRdsStatus('failed')).toBe('FAILED');
    expect(mapRdsStatus('stopped')).toBe('SUSPENDED');
  });
});

describe('HTTP error translation', () => {
  it('translates statuses to Cloudbase codes and flags retryability', () => {
    expect(translateHttpError('p', 401, {}).code).toBe('PROVIDER_AUTH_FAILED');
    expect(translateHttpError('p', 404, {}).code).toBe('PROVIDER_NOT_FOUND');
    expect(translateHttpError('p', 409, {}).code).toBe('PROVIDER_CONFLICT');
    expect(translateHttpError('p', 429, {}).retryable).toBe(true);
    expect(translateHttpError('p', 503, {}).retryable).toBe(true);
    expect(translateHttpError('p', 400, { detail: 'Quota limit exceeded' }).code).toBe('PROVIDER_QUOTA_EXCEEDED');
    expect(translateHttpError('p', 400, { detail: 'bad name' }).retryable).toBe(false);
  });

  it('never leaks credentials contained in provider error bodies', () => {
    const err = translateHttpError('p', 400, { detail: 'failed for mongodb+srv://admin:Sup3rSecret@cluster0.mongodb.net and Bearer abcdef123456' });
    expect(err.options.providerDetail).not.toContain('Sup3rSecret');
    expect(err.options.providerDetail).not.toContain('abcdef123456');
  });
});

describe('ProviderRegistry', () => {
  const registry = createDefaultRegistry();

  it('registers all five providers with honest capability declarations', () => {
    expect(registry.codes().sort()).toEqual(['aws-rds', 'cloudflare-r2', 'databasemart-vps', 'mongodb-atlas', 'supabase']);
    expect(registry.getCapabilities('databasemart-vps').engines).toEqual(['POSTGRESQL', 'MYSQL', 'MONGODB']);
    expect(registry.getCapabilities('databasemart-vps').supportsManualBackup).toBe(true);
    expect(registry.getCapabilities('supabase').platformManagedProject).toBe(true);
    expect(registry.getCapabilities('supabase').supportsManualBackup).toBe(false);
    expect(registry.getCapabilities('mongodb-atlas').supportsNetworkAccessRules).toBe(true);
    expect(registry.getCapabilities('aws-rds').engines).toEqual(['POSTGRESQL', 'MYSQL']);
    expect(registry.getCapabilities('cloudflare-r2').kind).toBe('object-storage');
  });

  it('refuses to build an adapter without credentials (PROVIDER_UNCONFIGURED)', () => {
    for (const code of ['databasemart-vps', 'mongodb-atlas', 'supabase', 'cloudflare-r2', 'aws-rds']) {
      try {
        registry.createAdapter(code, {});
        throw new Error('expected failure');
      } catch (err) {
        expect(err).toBeInstanceOf(ProviderError);
        expect((err as ProviderError).code).toBe('PROVIDER_UNCONFIGURED');
      }
    }
    expect(registry.missingCredentialFields('mongodb-atlas', { clientId: 'x' })).toEqual(['clientSecret']);
    expect(registry.missingCredentialFields('databasemart-vps', { host: '1.2.3.4', username: 'root' })).toEqual(['password (or privateKey)']);
  });

  it('rejects unknown providers and wrong provider kinds', () => {
    expect(() => registry.getDefinition('nope')).toThrow(ProviderError);
    expect(() => registry.getDatabaseProvider('cloudflare-r2', { accountId: 'a', accessKeyId: 'b', secretAccessKey: 'c' })).toThrow(/not a database provider/);
    expect(() => registry.getObjectStorageProvider('supabase', { accessToken: 't' })).toThrow(/not an object storage provider/);
  });
});

describe('MongoAtlasAdapter', () => {
  const creds = { clientId: 'client', clientSecret: 'secret', orgId: 'org1' };
  const tokenRoute = { match: /POST .*\/api\/oauth\/token/, body: { access_token: 'tok-1', expires_in: 3600 } };

  it('exchanges service account credentials for a bearer token and caches it', async () => {
    const { impl, calls } = fakeFetch([tokenRoute, { match: /GET .*\/orgs/, body: { results: [{ id: 'org1' }] } }]);
    const atlas = new MongoAtlasAdapter(creds, impl);
    await atlas.testConnection();
    await atlas.testConnection();
    const tokenCalls = calls.filter((c) => c.url.endsWith('/api/oauth/token'));
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].headers.Authorization).toBe(`Basic ${Buffer.from('client:secret').toString('base64')}`);
    expect(tokenCalls[0].body).toBe('grant_type=client_credentials');
    expect(calls.find((c) => c.url.includes('/orgs'))!.headers.Authorization).toBe('Bearer tok-1');
  });

  it('creates a cluster in a project and reports PROVISIONING, not ACTIVE', async () => {
    const { impl, calls } = fakeFetch([
      tokenRoute,
      { match: /GET .*\/groups\/byName\//, status: 404, body: { detail: 'not found' } },
      { match: /POST .*\/groups$/, body: { id: 'proj1' } },
      { match: /POST .*\/groups\/proj1\/clusters$/, body: { name: 'prod-db', stateName: 'CREATING', replicationSpecs: [{ regionConfigs: [{ providerName: 'AWS', regionName: 'US_EAST_1', electableSpecs: { instanceSize: 'M10' } }] }] } },
    ]);
    const atlas = new MongoAtlasAdapter(creds, impl);
    const res = await atlas.createDatabase({ name: 'prod-db', engine: 'MONGODB', region: 'US_EAST_1', tier: 'M10', organizationId: 'org_abc' });
    expect(res.status).toBe('PROVISIONING');
    expect(res.projectId).toBe('proj1');
    expect(res.tier).toBe('M10');
    const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/groups/proj1/clusters'))!;
    const body = JSON.parse(create.body!);
    expect(body.replicationSpecs[0].regionConfigs[0].electableSpecs.instanceSize).toBe('M10');
    expect(body.backupEnabled).toBe(true);
    expect(create.headers.Accept).toContain('vnd.atlas');
  });

  it('only reports ACTIVE once Atlas says IDLE', async () => {
    const { impl } = fakeFetch([tokenRoute, { match: /GET .*\/clusters\/prod-db/, body: { name: 'prod-db', stateName: 'IDLE', connectionStrings: { standardSrv: 'mongodb+srv://prod-db.abc.mongodb.net' } } }]);
    const atlas = new MongoAtlasAdapter(creds, impl);
    const res = await atlas.getDatabase({ resourceId: 'prod-db', projectId: 'proj1' });
    expect(res.status).toBe('ACTIVE');
    expect(res.host).toBe('prod-db.abc.mongodb.net');
  });

  it('rejects non-MongoDB engines', async () => {
    const atlas = new MongoAtlasAdapter(creds, fakeFetch([tokenRoute]).impl);
    await expect(atlas.createDatabase({ name: 'x1', engine: 'POSTGRESQL', region: 'US_EAST_1', tier: 'M10' })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
  });

  it('creates database users with a scoped role and rotates passwords', async () => {
    const { impl, calls } = fakeFetch([tokenRoute, { match: /POST .*databaseUsers$/, body: {} }, { match: /PATCH .*databaseUsers\/admin\/app/, body: {} }]);
    const atlas = new MongoAtlasAdapter(creds, impl);
    await atlas.createDatabaseUser({ resourceId: 'prod-db', projectId: 'proj1' }, { username: 'app', password: 'pw-1', roles: [{ database: 'app', role: 'readWrite' }] });
    await atlas.rotateDatabaseUserPassword({ resourceId: 'prod-db', projectId: 'proj1' }, 'app', 'pw-2');
    const create = JSON.parse(calls.find((c) => c.method === 'POST' && c.url.endsWith('databaseUsers'))!.body!);
    expect(create.scopes).toEqual([{ name: 'prod-db', type: 'CLUSTER' }]);
    expect(create.roles).toEqual([{ databaseName: 'app', roleName: 'readWrite' }]);
    expect(JSON.parse(calls.find((c) => c.method === 'PATCH')!.body!)).toEqual({ password: 'pw-2' });
  });

  it('configures network access list entries', async () => {
    const { impl, calls } = fakeFetch([tokenRoute, { match: /POST .*accessList$/, body: {} }]);
    const atlas = new MongoAtlasAdapter(creds, impl);
    await atlas.configureNetworkAccess({ resourceId: 'prod-db', projectId: 'proj1' }, [{ cidr: '203.0.113.0/24', comment: 'office' }]);
    expect(JSON.parse(calls.find((c) => c.url.endsWith('accessList'))!.body!)).toEqual([{ cidrBlock: '203.0.113.0/24', comment: 'office' }]);
  });

  it('refuses manual backups on tiers without cloud backup and never fakes completion', async () => {
    const shared = fakeFetch([tokenRoute, { match: /GET .*\/clusters\/free1/, body: { name: 'free1', stateName: 'IDLE', backupEnabled: false, replicationSpecs: [{ regionConfigs: [{ electableSpecs: { instanceSize: 'M0' } }] }] } }]);
    await expect(new MongoAtlasAdapter(creds, shared.impl).createBackup({ resourceId: 'free1', projectId: 'p' })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });

    const dedicated = fakeFetch([
      tokenRoute,
      { match: /GET .*\/clusters\/prod-db$/, body: { name: 'prod-db', stateName: 'IDLE', backupEnabled: true, replicationSpecs: [{ regionConfigs: [{ electableSpecs: { instanceSize: 'M10' } }] }] } },
      { match: /POST .*backup\/snapshots$/, body: { id: 'snap1', status: 'queued' } },
    ]);
    const backup = await new MongoAtlasAdapter(creds, dedicated.impl).createBackup({ resourceId: 'prod-db', projectId: 'p' });
    expect(backup.status).toBe('IN_PROGRESS');
  });

  it('maps snapshot completion only from the provider status', async () => {
    const { impl } = fakeFetch([tokenRoute, { match: /GET .*snapshots\/snap1/, body: { id: 'snap1', status: 'completed', createdAt: '2026-01-01T00:00:00Z' } }]);
    const b = await new MongoAtlasAdapter(creds, impl).getBackup({ resourceId: 'prod-db', projectId: 'p' }, 'snap1');
    expect(b.status).toBe('COMPLETED');
  });

  it('translates provider outages into retryable errors', async () => {
    const { impl } = fakeFetch([tokenRoute, { match: /GET .*clusters/, status: 503, body: { detail: 'maintenance' } }]);
    await expect(new MongoAtlasAdapter(creds, impl).getDatabase({ resourceId: 'x', projectId: 'p' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', options: expect.objectContaining({ retryable: true }) });
  });

  it('translates rejected credentials into non-retryable auth errors', async () => {
    const { impl } = fakeFetch([{ match: /oauth\/token/, status: 401, body: { error: 'invalid_client' } }]);
    await expect(new MongoAtlasAdapter(creds, impl).testConnection()).rejects.toMatchObject({ code: 'PROVIDER_AUTH_FAILED' });
  });
});

describe('SupabaseAdapter', () => {
  const creds = { accessToken: 'sbp_test', organizationSlug: 'my-org' };

  it('creates a project and reports PROVISIONING until ACTIVE_HEALTHY', async () => {
    const { impl, calls } = fakeFetch([{ match: /POST .*\/v1\/projects$/, body: { id: 'abcdefghijklmnopqrst', ref: 'abcdefghijklmnopqrst', name: 'app', region: 'us-east-1', status: 'COMING_UP' } }]);
    const sb = new SupabaseAdapter(creds, impl);
    const res = await sb.createDatabase({ name: 'app', engine: 'POSTGRESQL', region: 'us-east-1', tier: 'micro', adminPassword: 'Pa55-word-long' });
    expect(res.status).toBe('PROVISIONING');
    expect(res.resourceId).toBe('abcdefghijklmnopqrst');
    const body = JSON.parse(calls[0].body!);
    expect(body.organization_slug).toBe('my-org');
    expect(body.db_pass).toBe('Pa55-word-long');
    expect(calls[0].headers.Authorization).toBe('Bearer sbp_test');
  });

  it('requires a password and a PostgreSQL engine', async () => {
    const sb = new SupabaseAdapter(creds, fakeFetch([]).impl);
    await expect(sb.createDatabase({ name: 'app', engine: 'POSTGRESQL', region: 'us-east-1', tier: 'micro' })).rejects.toMatchObject({ code: 'PROVIDER_INVALID_REQUEST' });
    await expect(sb.createDatabase({ name: 'app', engine: 'MONGODB', region: 'us-east-1', tier: 'micro', adminPassword: 'x' })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
  });

  it('auto-resolves the organization only when exactly one is accessible', async () => {
    const one = fakeFetch([{ match: /GET .*\/organizations$/, body: [{ id: 'o1', slug: 'solo', name: 'Solo' }] }, { match: /POST .*\/projects$/, body: { id: 'r1', name: 'a', status: 'COMING_UP' } }]);
    await new SupabaseAdapter({ accessToken: 't' }, one.impl).createDatabase({ name: 'app', engine: 'POSTGRESQL', region: 'us-east-1', tier: 'micro', adminPassword: 'pw' });
    expect(JSON.parse(one.calls.find((c) => c.method === 'POST')!.body!).organization_slug).toBe('solo');

    const many = fakeFetch([{ match: /GET .*\/organizations$/, body: [{ id: 'o1', slug: 'a', name: 'A' }, { id: 'o2', slug: 'b', name: 'B' }] }]);
    await expect(new SupabaseAdapter({ accessToken: 't' }, many.impl).createDatabase({ name: 'app', engine: 'POSTGRESQL', region: 'us-east-1', tier: 'micro', adminPassword: 'pw' })).rejects.toMatchObject({ code: 'PROVIDER_INVALID_REQUEST' });
  });

  it('exposes connection info without the password and gates the service role key', async () => {
    const routes = [
      { match: /GET .*\/projects\/ref1$/, body: { id: 'ref1', ref: 'ref1', name: 'app', status: 'ACTIVE_HEALTHY', database: { host: 'db.ref1.supabase.co' } } },
      { match: /GET .*\/projects\/ref1\/api-keys/, body: [{ name: 'anon', api_key: 'anon-key' }, { name: 'service_role', api_key: 'service-key' }] },
      { match: /GET .*\/config\/database\/pooler/, body: [{ db_host: 'aws-0-us-east-1.pooler.supabase.com' }] },
    ];
    const sb = new SupabaseAdapter(creds, fakeFetch(routes).impl);
    const plain = await sb.getConnectionInfo({ resourceId: 'ref1' });
    expect(plain.privileged).toBeUndefined();
    expect(plain.uri).not.toMatch(/:[^@/]+@/); // no embedded password
    expect(plain.endpoints?.anonKey).toBe('anon-key');
    expect(plain.endpoints?.pooler).toContain('pooler');
    const priv = await new SupabaseAdapter(creds, fakeFetch(routes).impl).getConnectionInfo({ resourceId: 'ref1' }, { includePrivileged: true });
    expect(priv.privileged?.serviceRoleKey).toBe('service-key');
  });

  it('honestly refuses unsupported backup operations', async () => {
    const sb = new SupabaseAdapter(creds, fakeFetch([]).impl);
    await expect(sb.createBackup()).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
    await expect(sb.restoreBackup()).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
  });

  it('lists provider-managed backups and deletes projects', async () => {
    const { impl, calls } = fakeFetch([
      { match: /GET .*database\/backups/, body: { backups: [{ id: 1, status: 'COMPLETED', inserted_at: '2026-01-01T00:00:00Z' }] } },
      { match: /DELETE .*\/projects\/ref1/, body: {} },
    ]);
    const sb = new SupabaseAdapter(creds, impl);
    const backups = await sb.listBackups({ resourceId: 'ref1' });
    expect(backups[0]).toMatchObject({ backupId: '1', status: 'COMPLETED' });
    await sb.deleteDatabase({ resourceId: 'ref1' });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
  });

  it('reports service health as metrics', async () => {
    const { impl } = fakeFetch([{ match: /GET .*health/, body: [{ name: 'db', healthy: true, status: 'ACTIVE_HEALTHY' }, { name: 'auth', healthy: false, status: 'UNHEALTHY' }] }]);
    const m = await new SupabaseAdapter(creds, impl).getMetrics({ resourceId: 'ref1' });
    expect(m.metrics).toEqual([
      { name: 'service_health_db', unit: 'boolean', value: 1 },
      { name: 'service_health_auth', unit: 'boolean', value: 0 },
    ]);
  });
});

describe('AwsRdsAdapter', () => {
  const rdsMock = mockClient(RDSClient);
  const cwMock = mockClient(CloudWatchClient);
  beforeEach(() => {
    rdsMock.reset();
    cwMock.reset();
  });
  const adapter = () => new AwsRdsAdapter({ region: 'us-east-1', accessKeyId: 'AKIA_TEST', secretAccessKey: 'secret', vpcSecurityGroupIds: ['sg-1'], dbSubnetGroupName: 'subnets' }, undefined, () => 1700000000000);

  it('requires a region and consistent static credentials', () => {
    expect(() => new AwsRdsAdapter({ region: '' })).toThrow(ProviderError);
    expect(() => new AwsRdsAdapter({ region: 'us-east-1', accessKeyId: 'only-id' })).toThrow(/incomplete/);
    expect(() => new AwsRdsAdapter({ region: 'us-east-1' })).not.toThrow(); // IAM role / default chain
  });

  it('creates an encrypted, private PostgreSQL instance and reports PROVISIONING', async () => {
    rdsMock.on(CreateDBInstanceCommand).resolves({ DBInstance: { DBInstanceIdentifier: 'app-db', DBInstanceStatus: 'creating', Engine: 'postgres', DBInstanceClass: 'db.t4g.micro', AllocatedStorage: 20 } });
    const res = await adapter().createDatabase({ name: 'app-db', engine: 'POSTGRESQL', region: 'us-east-1', tier: 'db.t4g.micro', adminPassword: 'Str0ng-pass-word', organizationId: 'org1' });
    expect(res.status).toBe('PROVISIONING');
    const input = rdsMock.commandCalls(CreateDBInstanceCommand)[0].args[0].input;
    expect(input.Engine).toBe('postgres');
    expect(input.StorageEncrypted).toBe(true);
    expect(input.PubliclyAccessible).toBe(false);
    expect(input.VpcSecurityGroupIds).toEqual(['sg-1']);
    expect(input.Tags).toEqual(expect.arrayContaining([{ Key: 'cloudbase:organization', Value: 'org1' }]));
  });

  it('supports MySQL and rejects MongoDB', async () => {
    rdsMock.on(CreateDBInstanceCommand).resolves({ DBInstance: { DBInstanceIdentifier: 'my-db', DBInstanceStatus: 'creating', Engine: 'mysql' } });
    const res = await adapter().createDatabase({ name: 'my-db', engine: 'MYSQL', region: 'us-east-1', tier: 'db.t4g.micro', adminPassword: 'pw' });
    expect(res.engine).toBe('MYSQL');
    expect(rdsMock.commandCalls(CreateDBInstanceCommand)[0].args[0].input.Engine).toBe('mysql');
    await expect(adapter().createDatabase({ name: 'm', engine: 'MONGODB', region: 'us-east-1', tier: 'x', adminPassword: 'pw' })).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' });
  });

  it('reports ACTIVE only when RDS says available', async () => {
    rdsMock.on(DescribeDBInstancesCommand).resolves({ DBInstances: [{ DBInstanceIdentifier: 'app-db', DBInstanceStatus: 'available', Engine: 'postgres', Endpoint: { Address: 'app-db.xyz.rds.amazonaws.com', Port: 5432 } }] });
    const res = await adapter().getDatabase({ resourceId: 'app-db' });
    expect(res.status).toBe('ACTIVE');
    expect(res.host).toBe('app-db.xyz.rds.amazonaws.com');
    const info = await adapter().getConnectionInfo({ resourceId: 'app-db' });
    expect(info.uri).toBe('postgresql://cloudbase_admin@app-db.xyz.rds.amazonaws.com:5432/');
  });

  it('translates not-found, conflict and quota errors', async () => {
    const mk = (name: string, status = 400) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    rdsMock.on(DescribeDBInstancesCommand).rejects(mk('DBInstanceNotFoundFault', 404));
    await expect(adapter().getDatabase({ resourceId: 'x' })).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
    rdsMock
      .on(CreateDBInstanceCommand)
      .rejectsOnce(mk('DBInstanceAlreadyExistsFault'))
      .rejectsOnce(mk('InstanceQuotaExceededFault'));
    await expect(adapter().createDatabase({ name: 'a-db', engine: 'POSTGRESQL', region: 'us-east-1', tier: 't', adminPassword: 'pw' })).rejects.toMatchObject({ code: 'PROVIDER_CONFLICT' });
    await expect(adapter().createDatabase({ name: 'a-db', engine: 'POSTGRESQL', region: 'us-east-1', tier: 't', adminPassword: 'pw' })).rejects.toMatchObject({ code: 'PROVIDER_QUOTA_EXCEEDED' });
    rdsMock.on(DescribeDBInstancesCommand).rejects(mk('Throttling', 400));
    await expect(adapter().testConnection()).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });
  });

  it('takes a final snapshot when deleting', async () => {
    rdsMock.on(DeleteDBInstanceCommand).resolves({});
    await adapter().deleteDatabase({ resourceId: 'app-db' });
    const input = rdsMock.commandCalls(DeleteDBInstanceCommand)[0].args[0].input;
    expect(input.SkipFinalSnapshot).toBe(false);
    expect(input.FinalDBSnapshotIdentifier).toContain('app-db-final-');
  });

  it('snapshots report IN_PROGRESS until RDS says available, and restore creates a new instance', async () => {
    rdsMock.on(CreateDBSnapshotCommand).resolves({ DBSnapshot: { DBSnapshotIdentifier: 'snap-1', Status: 'creating' } });
    const b = await adapter().createBackup({ resourceId: 'app-db' });
    expect(b.status).toBe('IN_PROGRESS');
    rdsMock.on(DescribeDBSnapshotsCommand).resolves({ DBSnapshots: [{ DBSnapshotIdentifier: 'snap-1', Status: 'available', SnapshotCreateTime: new Date('2026-01-01T00:00:00Z') }] });
    expect((await adapter().getBackup({ resourceId: 'app-db' }, 'snap-1')).status).toBe('COMPLETED');
    rdsMock.on(RestoreDBInstanceFromDBSnapshotCommand).resolves({ DBInstance: { DBInstanceIdentifier: 'app-db-restore-1' } });
    const r = await adapter().restoreBackup({ resourceId: 'app-db' }, 'snap-1');
    expect(r.targetResourceId).toBe('app-db-restore-1');
    expect(r.status).toBe('IN_PROGRESS');
  });

  it('reads CloudWatch metrics and does not invent values when there are no datapoints', async () => {
    cwMock.on(GetMetricStatisticsCommand).resolves({ Datapoints: [] });
    cwMock.on(GetMetricStatisticsCommand, { MetricName: 'CPUUtilization' }).resolves({ Datapoints: [{ Average: 12.5, Timestamp: new Date('2026-01-01T00:00:00Z') }] });
    const m = await adapter().getMetrics({ resourceId: 'app-db' });
    expect(m.metrics.find((x) => x.name === 'CPUUtilization')!.value).toBe(12.5);
    expect(m.metrics.find((x) => x.name === 'FreeStorageSpace')!.value).toBeNull();
  });
});

describe('CloudflareR2Adapter', () => {
  const s3Mock = mockClient(S3Client);
  beforeEach(() => s3Mock.reset());
  const creds = { accountId: 'acct', accessKeyId: 'AKID', secretAccessKey: 'SECRET' };

  it('configures the account-scoped R2 endpoint', async () => {
    const adapter = new CloudflareR2Adapter(creds);
    const url = await adapter.getDownloadUrl('my-bucket', 'a/b.txt', { expiresInSeconds: 60 });
    expect(url).toContain('acct.r2.cloudflarestorage.com');
    expect(url).toContain('X-Amz-Signature=');
    expect(url).toContain('X-Amz-Expires=60');
    const up = await adapter.getUploadUrl('my-bucket', 'a/b.txt', { contentType: 'text/plain' });
    expect(up).toContain('X-Amz-Signature=');
  });

  it('caps presigned URL lifetime at one hour', async () => {
    const url = await new CloudflareR2Adapter(creds).getDownloadUrl('b', 'k', { expiresInSeconds: 999999 });
    expect(url).toContain('X-Amz-Expires=3600');
  });

  it('creates, lists and tests buckets', async () => {
    s3Mock.on(CreateBucketCommand).resolves({});
    s3Mock.on(ListBucketsCommand).resolves({ Buckets: [{ Name: 'one', CreationDate: new Date('2026-01-01T00:00:00Z') }] });
    const adapter = new CloudflareR2Adapter(creds);
    await adapter.createBucket('one', { locationHint: 'weur' });
    expect(s3Mock.commandCalls(CreateBucketCommand)[0].args[0].input.CreateBucketConfiguration).toEqual({ LocationConstraint: 'weur' });
    expect((await adapter.listBuckets()).map((b) => b.name)).toEqual(['one']);
    expect((await adapter.testConnection()).status).toBe('HEALTHY');
  });

  it('uploads, lists and deletes objects', async () => {
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(DeleteObjectCommand).resolves({});
    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'a.txt', Size: 10 }], IsTruncated: false });
    const adapter = new CloudflareR2Adapter(creds);
    await adapter.uploadObject('b', 'a.txt', 'hello', { contentType: 'text/plain' });
    expect(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input).toMatchObject({ Bucket: 'b', Key: 'a.txt', ContentType: 'text/plain' });
    expect((await adapter.listObjects('b')).objects[0]).toMatchObject({ key: 'a.txt', sizeBytes: 10 });
    await adapter.deleteObject('b', 'a.txt');
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
  });

  it('computes bucket usage across pages and flags partial scans', async () => {
    s3Mock
      .on(ListObjectsV2Command)
      .resolvesOnce({ Contents: [{ Key: 'a', Size: 100 }, { Key: 'b', Size: 50 }], IsTruncated: true, NextContinuationToken: 't1' })
      .resolvesOnce({ Contents: [{ Key: 'c', Size: 25 }], IsTruncated: false });
    const full = await new CloudflareR2Adapter(creds).getBucketUsage('b');
    expect(full).toEqual({ objectCount: 3, sizeBytes: 175, partial: false });

    s3Mock.reset();
    s3Mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'a', Size: 1 }, { Key: 'b', Size: 1 }], IsTruncated: true, NextContinuationToken: 'more' });
    const capped = await new CloudflareR2Adapter(creds).getBucketUsage('b', { maxObjects: 2 });
    expect(capped.partial).toBe(true);
  });

  it('translates missing buckets and access errors', async () => {
    s3Mock.on(ListObjectsV2Command).rejects(Object.assign(new Error('nope'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } }));
    await expect(new CloudflareR2Adapter(creds).listObjects('missing')).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
    s3Mock.on(ListBucketsCommand).rejects(Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }));
    await expect(new CloudflareR2Adapter(creds).testConnection()).rejects.toMatchObject({ code: 'PROVIDER_AUTH_FAILED' });
  });
});
