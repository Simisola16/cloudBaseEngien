import { Injectable, Optional } from '@nestjs/common';
import {
  createDefaultRegistry,
  ProviderError,
  type CredentialPayload,
  type DatabaseProvider,
  type ObjectStorageProvider,
  type ProviderRegistry,
} from '@cloudbase/providers';
import { ProviderCode } from '@cloudbase/shared';
import { PrismaService } from './prisma.service';
import { AppConfigService } from './config.service';

export interface ResolvedCredentials {
  payload: CredentialPayload | null;
  source: 'database' | 'environment' | null;
  label?: string;
  rotatedAt?: Date | null;
  lastTestedAt?: Date | null;
  lastTestStatus?: string | null;
  lastTestError?: string | null;
}

@Injectable()
export class ProviderRuntimeService {
  readonly registry: ProviderRegistry;

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    @Optional() registryOverride?: ProviderRegistry,
  ) {
    this.registry = registryOverride ?? createDefaultRegistry();
  }

  private envCredentialsFor(code: string): CredentialPayload | null {
    const c = this.appConfig.config;
    switch (code) {
      case ProviderCode.DATABASEMART_VPS:
        if (c.databasemartVps.host && c.databasemartVps.username && (c.databasemartVps.password || c.databasemartVps.privateKey)) {
          return {
            host: c.databasemartVps.host,
            username: c.databasemartVps.username,
            ...(c.databasemartVps.password ? { password: c.databasemartVps.password } : {}),
            ...(c.databasemartVps.privateKey ? { privateKey: c.databasemartVps.privateKey } : {}),
            ...(c.databasemartVps.sshPort ? { sshPort: c.databasemartVps.sshPort } : {}),
            ...(c.databasemartVps.publicHost ? { publicHost: c.databasemartVps.publicHost } : {}),
          };
        }
        return null;
      case ProviderCode.MONGODB_ATLAS:
        if (c.atlas.clientId && c.atlas.clientSecret) {
          return { clientId: c.atlas.clientId, clientSecret: c.atlas.clientSecret };
        }
        return null;
      case ProviderCode.SUPABASE:
        if (c.supabase.accessToken) {
          return { accessToken: c.supabase.accessToken, ...(c.supabase.organizationSlug ? { organizationSlug: c.supabase.organizationSlug } : {}) };
        }
        return null;
      case ProviderCode.AWS_RDS:
        if (c.aws.region && c.aws.accessKeyId && c.aws.secretAccessKey) {
          return { region: c.aws.region, accessKeyId: c.aws.accessKeyId, secretAccessKey: c.aws.secretAccessKey };
        }
        return null;
      case ProviderCode.CLOUDFLARE_R2:
        if (c.cloudflare.accountId && c.cloudflare.accessKeyId && c.cloudflare.secretAccessKey) {
          return {
            accountId: c.cloudflare.accountId,
            accessKeyId: c.cloudflare.accessKeyId,
            secretAccessKey: c.cloudflare.secretAccessKey,
          };
        }
        return null;
      default:
        return null;
    }
  }

  async resolveCredentials(providerId: string, providerCode: string): Promise<ResolvedCredentials> {
    const stored = await this.prisma.providerCredential.findFirst({
      where: { providerId, isActive: true },
      orderBy: { updatedAt: 'desc' },
    });
    if (stored) {
      const payload = this.appConfig.cipher.decryptJson<CredentialPayload>(stored.encryptedPayload);
      return {
        payload,
        source: 'database',
        label: stored.label,
        rotatedAt: stored.rotatedAt,
        lastTestedAt: stored.lastTestedAt,
        lastTestStatus: stored.lastTestStatus,
        lastTestError: stored.lastTestError,
      };
    }
    const fromEnv = this.envCredentialsFor(providerCode);
    if (fromEnv) return { payload: fromEnv, source: 'environment' };
    return { payload: null, source: null };
  }

  async computeAvailability(provider: { id: string; code: string; isEnabled: boolean; healthStatus: string }): Promise<
    'AVAILABLE' | 'AWAITING_CREDENTIALS' | 'DISABLED' | 'UNHEALTHY'
  > {
    if (!this.registry.has(provider.code)) return 'DISABLED';
    const creds = await this.resolveCredentials(provider.id, provider.code);
    const missing = this.registry.missingCredentialFields(provider.code, creds.payload);
    if (missing.length > 0) return 'AWAITING_CREDENTIALS';
    if (!provider.isEnabled) return 'DISABLED';
    if (provider.healthStatus === 'OUTAGE') return 'UNHEALTHY';
    return 'AVAILABLE';
  }

  async getDatabaseAdapter(provider: { id: string; code: string; isEnabled: boolean }): Promise<DatabaseProvider> {
    if (!provider.isEnabled) {
      throw new ProviderError('PROVIDER_UNCONFIGURED', `Provider "${provider.code}" is disabled by the platform administrator.`, {
        providerCode: provider.code,
        retryable: false,
      });
    }
    const creds = await this.resolveCredentials(provider.id, provider.code);
    return this.registry.getDatabaseProvider(provider.code, creds.payload);
  }

  async getStorageAdapter(provider: { id: string; code: string; isEnabled: boolean }): Promise<ObjectStorageProvider> {
    if (!provider.isEnabled) {
      throw new ProviderError('PROVIDER_UNCONFIGURED', `Provider "${provider.code}" is disabled by the platform administrator.`, {
        providerCode: provider.code,
        retryable: false,
      });
    }
    const creds = await this.resolveCredentials(provider.id, provider.code);
    return this.registry.getObjectStorageProvider(provider.code, creds.payload);
  }
}
