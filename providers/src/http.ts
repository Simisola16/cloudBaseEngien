import { redactSensitiveData } from '@cloudbase/security';
import { ProviderError } from './interfaces';

export type FetchLike = (input: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  /** Pre-encoded body (e.g. form data). When set, `body` is ignored. */
  rawBody?: string;
  timeoutMs?: number;
}

export interface HttpResult<T> {
  status: number;
  data: T;
}

/** Minimal JSON HTTP client with timeouts and provider error translation. */
export class JsonHttpClient {
  constructor(
    private readonly providerCode: string,
    private readonly fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
    private readonly defaultTimeoutMs = 20000,
  ) {}

  async request<T = unknown>(url: string, options: HttpRequestOptions = {}): Promise<HttpResult<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? this.defaultTimeoutMs);
    const headers: Record<string, string> = { Accept: 'application/json', ...(options.headers ?? {}) };
    let body: string | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    }
    let response;
    try {
      response = await this.fetchImpl(url, { method: options.method ?? 'GET', headers, body, signal: controller.signal });
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        throw new ProviderError('PROVIDER_TIMEOUT', 'The provider did not respond in time.', { providerCode: this.providerCode, retryable: true });
      }
      throw new ProviderError('PROVIDER_UNAVAILABLE', 'The provider could not be reached.', {
        providerCode: this.providerCode,
        retryable: true,
        providerDetail: scrub((err as Error).message),
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) throw translateHttpError(this.providerCode, response.status, parsed);
    return { status: response.status, data: parsed as T };
  }
}

function scrub(value: string): string {
  return String(redactSensitiveData(value)).slice(0, 500);
}

function extractDetail(body: unknown): string {
  if (!body) return '';
  if (typeof body === 'string') return scrub(body);
  const obj = body as Record<string, unknown>;
  const candidate = obj.detail ?? obj.message ?? obj.error_description ?? obj.error ?? obj.reason;
  return scrub(typeof candidate === 'string' ? candidate : JSON.stringify(redactSensitiveData(body)));
}

/** Maps provider HTTP failures to Cloudbase error codes; never leaks raw provider payloads to customers. */
export function translateHttpError(providerCode: string, status: number, body: unknown): ProviderError {
  const detail = extractDetail(body);
  const base = { providerCode, httpStatus: status, providerDetail: detail };
  if (status === 401) return new ProviderError('PROVIDER_AUTH_FAILED', 'Cloudbase could not authenticate with the provider. An administrator has been notified.', { ...base, retryable: false });
  if (status === 403) {
    const quota = /quota|limit|capacity/i.test(detail);
    return quota
      ? new ProviderError('PROVIDER_QUOTA_EXCEEDED', 'The provider rejected the request because a quota or limit was reached.', { ...base, retryable: false })
      : new ProviderError('PROVIDER_AUTH_FAILED', 'The provider credentials do not have permission for this operation.', { ...base, retryable: false });
  }
  if (status === 404) return new ProviderError('PROVIDER_NOT_FOUND', 'The resource was not found at the provider.', { ...base, retryable: false });
  if (status === 409) return new ProviderError('PROVIDER_CONFLICT', 'The provider reports a conflict (the resource may already exist or be changing state).', { ...base, retryable: false });
  if (status === 429) return new ProviderError('PROVIDER_RATE_LIMITED', 'The provider is rate limiting requests. Cloudbase will retry.', { ...base, retryable: true });
  if (status === 402 || (status === 400 && /quota|limit exceeded|insufficient/i.test(detail))) {
    return new ProviderError('PROVIDER_QUOTA_EXCEEDED', 'The provider rejected the request because a quota or limit was reached.', { ...base, retryable: false });
  }
  if (status >= 400 && status < 500) return new ProviderError('PROVIDER_INVALID_REQUEST', `The provider rejected the request${detail ? `: ${detail}` : '.'}`, { ...base, retryable: false });
  if (status >= 500) return new ProviderError('PROVIDER_UNAVAILABLE', 'The provider is currently unavailable.', { ...base, retryable: true });
  return new ProviderError('PROVIDER_UNKNOWN', 'An unexpected provider error occurred.', { ...base, retryable: false });
}

/** Translates AWS SDK v3 style errors (name/$metadata) into ProviderError. */
export function translateAwsError(providerCode: string, err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  const e = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number }; Code?: string };
  const name = e.name ?? e.Code ?? 'UnknownError';
  const status = e.$metadata?.httpStatusCode;
  const detail = scrub(`${name}: ${e.message ?? ''}`);
  const base = { providerCode, httpStatus: status, providerDetail: detail };
  if (/NotFound|NoSuchBucket|NoSuchKey|DBInstanceNotFound|DBSnapshotNotFound/i.test(name)) return new ProviderError('PROVIDER_NOT_FOUND', 'The resource was not found at the provider.', { ...base, retryable: false });
  if (/AlreadyExists|BucketAlreadyOwnedByYou|BucketAlreadyExists|InvalidDBInstanceState|InvalidDBInstanceStateFault|DBInstanceAlreadyExists|InvalidDBSnapshotState/i.test(name)) return new ProviderError('PROVIDER_CONFLICT', 'The provider reports a conflict (the resource already exists or is changing state).', { ...base, retryable: false });
  if (/Quota|LimitExceeded|InsufficientDBInstanceCapacity|StorageQuotaExceeded/i.test(name)) return new ProviderError('PROVIDER_QUOTA_EXCEEDED', 'The provider rejected the request because a quota or capacity limit was reached.', { ...base, retryable: false });
  if (/Throttl|SlowDown|TooManyRequests|RequestLimitExceeded/i.test(name) || status === 429) return new ProviderError('PROVIDER_RATE_LIMITED', 'The provider is rate limiting requests. Cloudbase will retry.', { ...base, retryable: true });
  if (/AccessDenied|UnauthorizedOperation|InvalidClientTokenId|SignatureDoesNotMatch|AuthFailure|ExpiredToken|InvalidAccessKeyId|Forbidden/i.test(name) || status === 401 || status === 403) return new ProviderError('PROVIDER_AUTH_FAILED', 'Cloudbase could not authenticate with the provider or lacks permission for this operation.', { ...base, retryable: false });
  if (/Invalid|Malformed|Validation|InvalidParameter/i.test(name) || status === 400) return new ProviderError('PROVIDER_INVALID_REQUEST', `The provider rejected the request: ${scrub(e.message ?? name)}`, { ...base, retryable: false });
  if (/Timeout|ECONNRESET|ENOTFOUND|ECONNREFUSED|ServiceUnavailable|InternalFailure/i.test(name) || (status && status >= 500)) return new ProviderError('PROVIDER_UNAVAILABLE', 'The provider is currently unavailable.', { ...base, retryable: true });
  return new ProviderError('PROVIDER_UNKNOWN', 'An unexpected provider error occurred.', { ...base, retryable: false });
}
