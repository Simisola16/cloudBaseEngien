import { ProviderCode } from '@cloudbase/shared';
import type { ProviderCapabilities } from '@cloudbase/shared';
import type { FetchLike } from './http';
import {
  DATABASEMART_VPS_CAPABILITIES,
  DatabaseMartVpsAdapter,
  type DatabaseMartVpsCredentials,
  type SshExecFn,
} from './adapters/databasemart-vps.adapter';
import { ATLAS_CAPABILITIES, MongoAtlasAdapter, type AtlasCredentials } from './adapters/mongodb-atlas.adapter';
import { SUPABASE_CAPABILITIES, SupabaseAdapter, type SupabaseCredentials } from './adapters/supabase.adapter';
import { AWS_RDS_CAPABILITIES, AwsRdsAdapter, type AwsRdsClients, type AwsRdsCredentials } from './adapters/aws-rds.adapter';
import { CLOUDFLARE_R2_CAPABILITIES, CloudflareR2Adapter, type CloudflareR2Credentials } from './adapters/cloudflare-r2.adapter';
import {
  ProviderError,
  isDatabaseProvider,
  isObjectStorageProvider,
  type AnyProvider,
  type DatabaseProvider,
  type ObjectStorageProvider,
} from './interfaces';

export type CredentialPayload = Record<string, unknown>;

export interface ProviderDefinition {
  code: string;
  capabilities: ProviderCapabilities;
  /** Names of required fields in the credential payload (used by the admin UI and validation). */
  requiredCredentialFields: string[];
  optionalCredentialFields: string[];
  create(credentials: CredentialPayload): AnyProvider;
}

function missingFields(definition: ProviderDefinition, credentials: CredentialPayload | null | undefined): string[] {
  const missing = definition.requiredCredentialFields.filter((f) => {
    const v = credentials?.[f];
    return typeof v !== 'string' || v.trim() === '';
  });
  if (definition.code === ProviderCode.DATABASEMART_VPS) {
    const pw = credentials?.password;
    const pk = credentials?.privateKey;
    const hasPassword = typeof pw === 'string' && pw.trim() !== '';
    const hasKey = typeof pk === 'string' && pk.trim() !== '';
    if (!hasPassword && !hasKey) {
      missing.push('password (or privateKey)');
    }
  }
  return missing;
}

/**
 * Central registry of provider adapters. The application never imports a concrete adapter:
 * it asks the registry, which refuses to build an adapter without credentials so that an
 * unconfigured provider can never silently "succeed".
 */
export class ProviderRegistry {
  private readonly definitions = new Map<string, ProviderDefinition>();

  register(definition: ProviderDefinition): this {
    this.definitions.set(definition.code, definition);
    return this;
  }

  has(code: string): boolean {
    return this.definitions.has(code);
  }

  codes(): string[] {
    return [...this.definitions.keys()];
  }

  getDefinition(code: string): ProviderDefinition {
    const def = this.definitions.get(code);
    if (!def) throw new ProviderError('PROVIDER_NOT_FOUND', `Provider "${code}" is not registered.`, { providerCode: code, retryable: false });
    return def;
  }

  getCapabilities(code: string): ProviderCapabilities {
    return this.getDefinition(code).capabilities;
  }

  allCapabilities(): ProviderCapabilities[] {
    return [...this.definitions.values()].map((d) => d.capabilities);
  }

  /** Returns the credential fields an administrator still needs to supply. */
  missingCredentialFields(code: string, credentials: CredentialPayload | null | undefined): string[] {
    return missingFields(this.getDefinition(code), credentials);
  }

  createAdapter(code: string, credentials: CredentialPayload | null | undefined): AnyProvider {
    const def = this.getDefinition(code);
    const missing = missingFields(def, credentials);
    if (missing.length > 0) {
      throw new ProviderError('PROVIDER_UNCONFIGURED', `${def.capabilities.displayName} is awaiting credentials (missing: ${missing.join(', ')}).`, {
        providerCode: code,
        retryable: false,
      });
    }
    return def.create(credentials as CredentialPayload);
  }

  getDatabaseProvider(code: string, credentials: CredentialPayload | null | undefined): DatabaseProvider {
    const adapter = this.createAdapter(code, credentials);
    if (!isDatabaseProvider(adapter)) {
      throw new ProviderError('CAPABILITY_UNSUPPORTED', `${code} is not a database provider.`, { providerCode: code, retryable: false });
    }
    return adapter;
  }

  getObjectStorageProvider(code: string, credentials: CredentialPayload | null | undefined): ObjectStorageProvider {
    const adapter = this.createAdapter(code, credentials);
    if (!isObjectStorageProvider(adapter)) {
      throw new ProviderError('CAPABILITY_UNSUPPORTED', `${code} is not an object storage provider.`, { providerCode: code, retryable: false });
    }
    return adapter;
  }
}

export interface RegistryOverrides {
  fetch?: FetchLike;
  rds?: Partial<AwsRdsClients>;
  s3Client?: ConstructorParameters<typeof CloudflareR2Adapter>[1];
  sshExec?: SshExecFn;
  now?: () => number;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);

export function createDefaultRegistry(overrides: RegistryOverrides = {}): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register({
    code: ProviderCode.DATABASEMART_VPS,
    capabilities: DATABASEMART_VPS_CAPABILITIES,
    requiredCredentialFields: ['host', 'username'],
    optionalCredentialFields: ['password', 'privateKey', 'sshPort', 'publicHost', 'portRangeStart', 'portRangeEnd', 'backupDir'],
    create: (c) =>
      new DatabaseMartVpsAdapter(
        {
          host: str(c.host) as string,
          username: str(c.username) as string,
          password: str(c.password),
          privateKey: str(c.privateKey),
          sshPort: str(c.sshPort),
          publicHost: str(c.publicHost),
          portRangeStart: str(c.portRangeStart),
          portRangeEnd: str(c.portRangeEnd),
          backupDir: str(c.backupDir),
        } satisfies DatabaseMartVpsCredentials,
        overrides.sshExec,
        overrides.now,
      ),
  });
  registry.register({
    code: ProviderCode.MONGODB_ATLAS,
    capabilities: ATLAS_CAPABILITIES,
    requiredCredentialFields: ['clientId', 'clientSecret'],
    optionalCredentialFields: ['orgId'],
    create: (c) =>
      new MongoAtlasAdapter(
        { clientId: str(c.clientId) as string, clientSecret: str(c.clientSecret) as string, orgId: str(c.orgId) } satisfies AtlasCredentials,
        overrides.fetch,
        overrides.now,
      ),
  });
  registry.register({
    code: ProviderCode.SUPABASE,
    capabilities: SUPABASE_CAPABILITIES,
    requiredCredentialFields: ['accessToken'],
    optionalCredentialFields: ['organizationSlug'],
    create: (c) =>
      new SupabaseAdapter(
        { accessToken: str(c.accessToken) as string, organizationSlug: str(c.organizationSlug) } satisfies SupabaseCredentials,
        overrides.fetch,
        overrides.now,
      ),
  });
  registry.register({
    code: ProviderCode.AWS_RDS,
    capabilities: AWS_RDS_CAPABILITIES,
    // Static keys are optional (IAM role / default chain), region is not.
    requiredCredentialFields: ['region'],
    optionalCredentialFields: ['accessKeyId', 'secretAccessKey', 'vpcSecurityGroupIds', 'dbSubnetGroupName', 'publiclyAccessible'],
    create: (c) =>
      new AwsRdsAdapter(
        {
          region: str(c.region) as string,
          accessKeyId: str(c.accessKeyId),
          secretAccessKey: str(c.secretAccessKey),
          vpcSecurityGroupIds: strList(c.vpcSecurityGroupIds),
          dbSubnetGroupName: str(c.dbSubnetGroupName),
          publiclyAccessible: c.publiclyAccessible === true,
        } satisfies AwsRdsCredentials,
        overrides.rds,
        overrides.now,
      ),
  });
  registry.register({
    code: ProviderCode.CLOUDFLARE_R2,
    capabilities: CLOUDFLARE_R2_CAPABILITIES,
    requiredCredentialFields: ['accountId', 'accessKeyId', 'secretAccessKey'],
    optionalCredentialFields: ['endpoint'],
    create: (c) =>
      new CloudflareR2Adapter(
        {
          accountId: str(c.accountId) as string,
          accessKeyId: str(c.accessKeyId) as string,
          secretAccessKey: str(c.secretAccessKey) as string,
          endpoint: str(c.endpoint),
        } satisfies CloudflareR2Credentials,
        overrides.s3Client,
        overrides.now,
      ),
  });
  return registry;
}
