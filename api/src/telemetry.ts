import pino from 'pino';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { redactSensitiveData } from '@cloudbase/security';

let otelSdk: NodeSDK | null = null;

export function createLogger(serviceName = 'cloudbase-api', level = process.env.LOG_LEVEL ?? 'info') {
  return pino({
    name: serviceName,
    level: process.env.APP_ENV === 'test' ? 'silent' : level,
    formatters: {
      log(object) {
        return redactSensitiveData(object) as Record<string, unknown>;
      },
    },
    redact: {
      paths: [
        'password',
        'passwordHash',
        'secret',
        'token',
        'authorization',
        'req.headers.authorization',
        'req.headers["x-api-key"]',
        'req.headers.cookie',
        '*.password',
        '*.secret',
        '*.token',
        '*.clientSecret',
        '*.secretAccessKey',
      ],
      censor: '[REDACTED]',
    },
  });
}

export const logger = createLogger();

export function initTelemetry(serviceName = 'cloudbase-api'): void {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint || otelSdk) return;
  try {
    otelSdk = new NodeSDK({
      resource: new Resource({
        [ATTR_SERVICE_NAME]: serviceName,
        [ATTR_SERVICE_VERSION]: '0.1.0',
      }),
      traceExporter: new OTLPTraceExporter({ url: endpoint }),
    });
    otelSdk.start();
    logger.info({ endpoint }, 'OpenTelemetry tracing initialized');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'OpenTelemetry failed to initialize');
  }
}

export async function shutdownTelemetry(): Promise<void> {
  if (!otelSdk) return;
  try {
    await otelSdk.shutdown();
  } finally {
    otelSdk = null;
  }
}
