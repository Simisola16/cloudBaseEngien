import pino from 'pino';
import { loadConfig } from '@cloudbase/config';
import { getPrismaClient } from '@cloudbase/database';
import { createDefaultRegistry, type CredentialPayload } from '@cloudbase/providers';
import { redactSensitiveData, SecretCipher } from '@cloudbase/security';
import { ProviderCode } from '@cloudbase/shared';

export const workerConfig = loadConfig({
  ...process.env,
  DATABASE_URL: process.env.DATABASE_URL || 'postgresql://localhost:5432/cloudbase',
  AUTH_SECRET: process.env.AUTH_SECRET || 'development-worker-auth-secret-placeholder',
  ENCRYPTION_MASTER_KEY: process.env.ENCRYPTION_MASTER_KEY || 'development-worker-master-key-placeholder',
});

export const prisma = getPrismaClient();
export const cipher = new SecretCipher(workerConfig.encryptionMasterKey, 1);
export const registry = createDefaultRegistry();

export const logger = pino({
  name: 'cloudbase-worker',
  level: workerConfig.logLevel,
  formatters: {
    log(object) {
      return redactSensitiveData(object) as Record<string, unknown>;
    },
  },
});

export async function resolveProviderCredentials(providerId: string, code: string): Promise<CredentialPayload | null> {
  const stored = await prisma.providerCredential.findFirst({
    where: { providerId, isActive: true },
    orderBy: { updatedAt: 'desc' },
  });
  if (stored) {
    return cipher.decryptJson<CredentialPayload>(stored.encryptedPayload);
  }
  switch (code) {
    case ProviderCode.DATABASEMART_VPS:
      return workerConfig.databasemartVps.host &&
        workerConfig.databasemartVps.username &&
        (workerConfig.databasemartVps.password || workerConfig.databasemartVps.privateKey)
        ? {
            host: workerConfig.databasemartVps.host,
            username: workerConfig.databasemartVps.username,
            ...(workerConfig.databasemartVps.password ? { password: workerConfig.databasemartVps.password } : {}),
            ...(workerConfig.databasemartVps.privateKey ? { privateKey: workerConfig.databasemartVps.privateKey } : {}),
            ...(workerConfig.databasemartVps.sshPort ? { sshPort: workerConfig.databasemartVps.sshPort } : {}),
            ...(workerConfig.databasemartVps.publicHost ? { publicHost: workerConfig.databasemartVps.publicHost } : {}),
          }
        : null;
    case ProviderCode.MONGODB_ATLAS:
      return workerConfig.atlas.clientId && workerConfig.atlas.clientSecret
        ? { clientId: workerConfig.atlas.clientId, clientSecret: workerConfig.atlas.clientSecret }
        : null;
    case ProviderCode.SUPABASE:
      return workerConfig.supabase.accessToken
        ? { accessToken: workerConfig.supabase.accessToken, organizationSlug: workerConfig.supabase.organizationSlug }
        : null;
    case ProviderCode.AWS_RDS:
      return workerConfig.aws.region && workerConfig.aws.accessKeyId && workerConfig.aws.secretAccessKey
        ? {
            region: workerConfig.aws.region,
            accessKeyId: workerConfig.aws.accessKeyId,
            secretAccessKey: workerConfig.aws.secretAccessKey,
          }
        : null;
    case ProviderCode.CLOUDFLARE_R2:
      return workerConfig.cloudflare.accountId &&
        workerConfig.cloudflare.accessKeyId &&
        workerConfig.cloudflare.secretAccessKey
        ? {
            accountId: workerConfig.cloudflare.accountId,
            accessKeyId: workerConfig.cloudflare.accessKeyId,
            secretAccessKey: workerConfig.cloudflare.secretAccessKey,
          }
        : null;
    default:
      return null;
  }
}
