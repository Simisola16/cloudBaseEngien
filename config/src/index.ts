import { z } from 'zod';

/**
 * Environment validation. Core settings are mandatory (and strength-checked in
 * staging/production); provider settings are optional because an unconfigured
 * provider is reported honestly as UNCONFIGURED instead of being faked.
 */

const empty = (v: unknown) => {
  if (typeof v !== 'string') return v;
  const trimmed = v.trim();
  return trimmed === '' ? undefined : trimmed;
};
const optionalString = z.preprocess(empty, z.string().optional());

const envSchema = z.object({
  APP_ENV: z.preprocess(empty, z.enum(['development', 'staging', 'production', 'test']).default('development')),
  NODE_ENV: z.preprocess(empty, z.string().default('development')),
  PORT: z.preprocess(empty, z.coerce.number().int().positive().default(4000)),
  API_PUBLIC_URL: z.preprocess(empty, z.string().url().default('http://localhost:4000')),
  WEB_PUBLIC_URL: z.preprocess(empty, z.string().url().default('http://localhost:3000')),
  CORS_ORIGIN: z.preprocess(empty, z.string().default('http://localhost:3000')),

  DATABASE_URL: optionalString,
  REDIS_URL: optionalString,

  AUTH_SECRET: optionalString,
  AUTH_URL: optionalString,
  ACCESS_TOKEN_TTL_SECONDS: z.preprocess(empty, z.coerce.number().int().positive().default(900)),
  REFRESH_TOKEN_TTL_SECONDS: z.preprocess(empty, z.coerce.number().int().positive().default(2592000)),
  ENCRYPTION_MASTER_KEY: optionalString,

  PAYMENT_PROVIDER: z.preprocess(empty, z.enum(['paypal', 'flutterwave', 'stripe']).default('paypal')),

  PAYPAL_CLIENT_ID: optionalString,
  PAYPAL_CLIENT_SECRET: optionalString,
  PAYPAL_WEBHOOK_ID: optionalString,
  PAYPAL_MODE: z.preprocess(empty, z.enum(['sandbox', 'live']).default('sandbox')),

  FLUTTERWAVE_SECRET_KEY: optionalString,
  FLUTTERWAVE_PUBLIC_KEY: optionalString,
  FLUTTERWAVE_ENCRYPTION_KEY: optionalString,
  FLUTTERWAVE_WEBHOOK_SECRET_HASH: optionalString,

  STRIPE_SECRET_KEY: optionalString,
  STRIPE_PUBLISHABLE_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,

  DATABASEMART_VPS_HOST: optionalString,
  DATABASEMART_VPS_PORT: optionalString,
  DATABASEMART_VPS_USERNAME: optionalString,
  DATABASEMART_VPS_PASSWORD: optionalString,
  DATABASEMART_VPS_PRIVATE_KEY: optionalString,
  DATABASEMART_VPS_PUBLIC_HOST: optionalString,

  VULTR_API_KEY: optionalString,
  CONTABO_CLIENT_ID: optionalString,
  CONTABO_CLIENT_SECRET: optionalString,
  CONTABO_API_USER: optionalString,
  CONTABO_API_PASSWORD: optionalString,

  MONGODB_ATLAS_CLIENT_ID: optionalString,
  MONGODB_ATLAS_CLIENT_SECRET: optionalString,

  SUPABASE_ACCESS_TOKEN: optionalString,
  SUPABASE_ORGANIZATION_SLUG: optionalString,

  AWS_ACCESS_KEY_ID: optionalString,
  AWS_SECRET_ACCESS_KEY: optionalString,
  AWS_REGION: optionalString,

  CLOUDFLARE_ACCOUNT_ID: optionalString,
  CLOUDFLARE_ACCESS_KEY_ID: optionalString,
  CLOUDFLARE_SECRET_ACCESS_KEY: optionalString,
  STORAGE_BUCKET: optionalString,

  EMAIL_PROVIDER_API_KEY: optionalString,
  EMAIL_FROM: z.preprocess(empty, z.string().default('Database Orbit Billing <billing@databaseorbit.com>')),
  ADMIN_NOTIFICATION_EMAILS: z.preprocess(
    empty,
    z.string().default('olamilekanmuhayad@yahoo.com,villagecoders7@gmail.com'),
  ),
  SMTP_HOST: optionalString,
  SMTP_PORT: z.preprocess(empty, z.coerce.number().int().positive().default(587)),
  SMTP_USER: optionalString,
  SMTP_PASS: optionalString,
  SMTP_SECURE: z.preprocess(empty, z.enum(['true', 'false']).default('false')),

  OTEL_EXPORTER_OTLP_ENDPOINT: optionalString,
  LOG_LEVEL: z.preprocess(empty, z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info')),

  SEED_SUPER_ADMIN_EMAIL: optionalString,
  SEED_SUPER_ADMIN_PASSWORD: optionalString,
});

export type RawEnv = z.infer<typeof envSchema>;

export interface CloudbaseConfig {
  env: RawEnv['APP_ENV'];
  isProduction: boolean;
  isDevelopment: boolean;
  isTest: boolean;
  port: number;
  apiPublicUrl: string;
  webPublicUrl: string;
  corsOrigins: string[];
  databaseUrl: string;
  redisUrl?: string;
  authSecret: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  encryptionMasterKey: string;
  paymentProvider: 'paypal' | 'flutterwave' | 'stripe';
  paypal: { clientId?: string; clientSecret?: string; webhookId?: string; mode: 'sandbox' | 'live' };
  flutterwave: { secretKey?: string; publicKey?: string; encryptionKey?: string; webhookSecretHash?: string };
  stripe: { secretKey?: string; publishableKey?: string; webhookSecret?: string };
  databasemartVps: {
    host?: string;
    sshPort?: string;
    username?: string;
    password?: string;
    privateKey?: string;
    publicHost?: string;
  };
  vultr: { apiKey?: string };
  contabo: { clientId?: string; clientSecret?: string; apiUser?: string; apiPassword?: string };
  atlas: { clientId?: string; clientSecret?: string };
  supabase: { accessToken?: string; organizationSlug?: string };
  aws: { accessKeyId?: string; secretAccessKey?: string; region?: string };
  cloudflare: { accountId?: string; accessKeyId?: string; secretAccessKey?: string; bucket?: string };
  email: {
    apiKey?: string;
    from: string;
    adminNotificationEmails: string[];
    smtp?: { host: string; port: number; user?: string; pass?: string; secure: boolean };
  };
  otlpEndpoint?: string;
  logLevel: string;
  /** Diagnostic flags. "Configured" means credentials are present, NOT that they were verified live. */
  flags: {
    paymentProvider: 'paypal' | 'flutterwave' | 'stripe';
    paypalMode: 'sandbox' | 'live';
    isPayPalConfigured: boolean;
    isPayPalWebhookConfigured: boolean;
    isFlutterwaveConfigured: boolean;
    isFlutterwaveWebhookConfigured: boolean;
    isStripeConfigured: boolean;
    isStripeWebhookConfigured: boolean;
    isAtlasConfigured: boolean;
    isSupabaseConfigured: boolean;
    isAwsRdsConfigured: boolean;
    isR2Configured: boolean;
    isVultrConfigured: boolean;
    isContaboConfigured: boolean;
    isRedisConfigured: boolean;
    isEmailConfigured: boolean;
    isTelemetryConfigured: boolean;
  };
}

export class ConfigValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid Cloudbase configuration:\n - ${issues.join('\n - ')}`);
    this.name = 'ConfigValidationError';
  }
}

const WEAK_SECRETS = new Set(['changeme', 'secret', 'password', 'dev-secret', 'development']);

function checkSecretStrength(name: string, value: string | undefined, strict: boolean, issues: string[]): void {
  if (!value) {
    issues.push(`${name} is required`);
    return;
  }
  if (strict && (value.length < 32 || WEAK_SECRETS.has(value.toLowerCase()))) {
    issues.push(`${name} must be at least 32 characters and not a well-known placeholder in staging/production`);
  }
}

export function loadConfig(source: Record<string, string | undefined> = process.env): CloudbaseConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    throw new ConfigValidationError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  const e = parsed.data;
  const strict = e.APP_ENV === 'production' || e.APP_ENV === 'staging';
  const issues: string[] = [];

  if (!e.DATABASE_URL) issues.push('DATABASE_URL is required');
  checkSecretStrength('AUTH_SECRET', e.AUTH_SECRET, strict, issues);
  checkSecretStrength('ENCRYPTION_MASTER_KEY', e.ENCRYPTION_MASTER_KEY, strict, issues);
  if (strict && !e.REDIS_URL) issues.push('REDIS_URL is required in staging/production (provisioning queue)');
  if (e.APP_ENV === 'production' && e.CORS_ORIGIN.includes('localhost')) {
    issues.push('CORS_ORIGIN must not reference localhost in production');
  }
  if (e.APP_ENV === 'production' && (e.STRIPE_SECRET_KEY ?? '').startsWith('sk_test_')) {
    issues.push('STRIPE_SECRET_KEY is a test-mode key; production requires live keys');
  }
  if (e.APP_ENV === 'production' && (e.FLUTTERWAVE_SECRET_KEY ?? '').startsWith('FLWSECK_TEST')) {
    issues.push('FLUTTERWAVE_SECRET_KEY is a test-mode key; production requires live keys');
  }
  if (Boolean(e.PAYPAL_CLIENT_ID) !== Boolean(e.PAYPAL_CLIENT_SECRET)) {
    issues.push('Both PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET must be set together');
  }
  if (issues.length > 0) throw new ConfigValidationError(issues);

  return {
    env: e.APP_ENV,
    isProduction: e.APP_ENV === 'production',
    isDevelopment: e.APP_ENV === 'development',
    isTest: e.APP_ENV === 'test',
    port: e.PORT,
    apiPublicUrl: e.API_PUBLIC_URL,
    webPublicUrl: e.WEB_PUBLIC_URL,
    corsOrigins: Array.from(
      new Set([
        ...e.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean),
        ...(e.APP_ENV === 'production'
          ? ['https://databaseorbit.com', 'https://www.databaseorbit.com']
          : []),
      ]),
    ),
    databaseUrl: e.DATABASE_URL as string,
    redisUrl: e.REDIS_URL,
    authSecret: e.AUTH_SECRET as string,
    accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: e.REFRESH_TOKEN_TTL_SECONDS,
    encryptionMasterKey: e.ENCRYPTION_MASTER_KEY as string,
    paymentProvider: e.PAYMENT_PROVIDER,
    paypal: {
      clientId: e.PAYPAL_CLIENT_ID,
      clientSecret: e.PAYPAL_CLIENT_SECRET,
      webhookId: e.PAYPAL_WEBHOOK_ID,
      mode: e.PAYPAL_MODE,
    },
    flutterwave: {
      secretKey: e.FLUTTERWAVE_SECRET_KEY,
      publicKey: e.FLUTTERWAVE_PUBLIC_KEY,
      encryptionKey: e.FLUTTERWAVE_ENCRYPTION_KEY,
      webhookSecretHash: e.FLUTTERWAVE_WEBHOOK_SECRET_HASH,
    },
    stripe: {
      secretKey: e.STRIPE_SECRET_KEY,
      publishableKey: e.STRIPE_PUBLISHABLE_KEY,
      webhookSecret: e.STRIPE_WEBHOOK_SECRET,
    },
    databasemartVps: {
      host: e.DATABASEMART_VPS_HOST,
      sshPort: e.DATABASEMART_VPS_PORT,
      username: e.DATABASEMART_VPS_USERNAME,
      password: e.DATABASEMART_VPS_PASSWORD,
      privateKey: e.DATABASEMART_VPS_PRIVATE_KEY,
      publicHost: e.DATABASEMART_VPS_PUBLIC_HOST,
    },
    vultr: { apiKey: e.VULTR_API_KEY },
    contabo: {
      clientId: e.CONTABO_CLIENT_ID,
      clientSecret: e.CONTABO_CLIENT_SECRET,
      apiUser: e.CONTABO_API_USER,
      apiPassword: e.CONTABO_API_PASSWORD,
    },
    atlas: { clientId: e.MONGODB_ATLAS_CLIENT_ID, clientSecret: e.MONGODB_ATLAS_CLIENT_SECRET },
    supabase: { accessToken: e.SUPABASE_ACCESS_TOKEN, organizationSlug: e.SUPABASE_ORGANIZATION_SLUG },
    aws: { accessKeyId: e.AWS_ACCESS_KEY_ID, secretAccessKey: e.AWS_SECRET_ACCESS_KEY, region: e.AWS_REGION },
    cloudflare: {
      accountId: e.CLOUDFLARE_ACCOUNT_ID,
      accessKeyId: e.CLOUDFLARE_ACCESS_KEY_ID,
      secretAccessKey: e.CLOUDFLARE_SECRET_ACCESS_KEY,
      bucket: e.STORAGE_BUCKET,
    },
    email: {
      apiKey: e.EMAIL_PROVIDER_API_KEY,
      from: e.EMAIL_FROM,
      adminNotificationEmails: e.ADMIN_NOTIFICATION_EMAILS.split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
      smtp: e.SMTP_HOST
        ? {
            host: e.SMTP_HOST,
            port: e.SMTP_PORT,
            user: e.SMTP_USER,
            pass: e.SMTP_PASS,
            secure: e.SMTP_SECURE === 'true' || e.SMTP_PORT === 465,
          }
        : undefined,
    },
    otlpEndpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT,
    logLevel: e.LOG_LEVEL,
    flags: {
      paymentProvider: e.PAYMENT_PROVIDER,
      paypalMode: e.PAYPAL_MODE,
      isPayPalConfigured: Boolean(e.PAYPAL_CLIENT_ID && e.PAYPAL_CLIENT_SECRET),
      isPayPalWebhookConfigured: Boolean(e.PAYPAL_CLIENT_ID && e.PAYPAL_CLIENT_SECRET && e.PAYPAL_WEBHOOK_ID),
      isFlutterwaveConfigured: Boolean(e.FLUTTERWAVE_SECRET_KEY),
      isFlutterwaveWebhookConfigured: Boolean(e.FLUTTERWAVE_SECRET_KEY && e.FLUTTERWAVE_WEBHOOK_SECRET_HASH),
      isStripeConfigured: Boolean(e.STRIPE_SECRET_KEY),
      isStripeWebhookConfigured: Boolean(e.STRIPE_SECRET_KEY && e.STRIPE_WEBHOOK_SECRET),
      isAtlasConfigured: Boolean(e.MONGODB_ATLAS_CLIENT_ID && e.MONGODB_ATLAS_CLIENT_SECRET),
      isSupabaseConfigured: Boolean(e.SUPABASE_ACCESS_TOKEN),
      isAwsRdsConfigured: Boolean(e.AWS_REGION && ((e.AWS_ACCESS_KEY_ID && e.AWS_SECRET_ACCESS_KEY) || false)),
      isR2Configured: Boolean(e.CLOUDFLARE_ACCOUNT_ID && e.CLOUDFLARE_ACCESS_KEY_ID && e.CLOUDFLARE_SECRET_ACCESS_KEY),
      isVultrConfigured: Boolean(e.VULTR_API_KEY),
      isContaboConfigured: Boolean(e.CONTABO_CLIENT_ID && e.CONTABO_CLIENT_SECRET && e.CONTABO_API_USER && e.CONTABO_API_PASSWORD),
      isRedisConfigured: Boolean(e.REDIS_URL),
      isEmailConfigured: Boolean(e.EMAIL_PROVIDER_API_KEY || (e.SMTP_HOST && e.SMTP_USER && e.SMTP_PASS)),
      isTelemetryConfigured: Boolean(e.OTEL_EXPORTER_OTLP_ENDPOINT),
    },
  };
}
