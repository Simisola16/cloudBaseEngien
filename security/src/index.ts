import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';

/**
 * AES-256-GCM envelope for secrets at rest (provider credentials, MFA secrets).
 * Format: v<keyVersion>:<iv b64>:<tag b64>:<ciphertext b64>
 * In production the master key must be injected from a dedicated secret manager.
 */
export class SecretCipher {
  private readonly key: Buffer;
  private readonly keyVersion: number;

  constructor(masterKey: string, keyVersion = 1) {
    if (!masterKey || masterKey.length < 16) {
      throw new Error('SecretCipher requires a master key of at least 16 characters');
    }
    // Static salt is acceptable here: the master key is high-entropy, scrypt is used for key stretching/normalization.
    this.key = scryptSync(masterKey, 'cloudbase.secret-cipher.v1', 32);
    this.keyVersion = keyVersion;
  }

  encryptSecret(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v${this.keyVersion}:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  decryptSecret(payload: string): string {
    const parts = payload.split(':');
    if (parts.length !== 4 || !parts[0].startsWith('v')) {
      throw new Error('Malformed encrypted payload');
    }
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('Unable to decrypt payload: wrong key or tampered data');
    }
  }

  encryptJson(value: unknown): string {
    return this.encryptSecret(JSON.stringify(value));
  }

  decryptJson<T = unknown>(payload: string): T {
    return JSON.parse(this.decryptSecret(payload)) as T;
  }
}

const SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|token|authorization|api[-_]?key|x-api-key|cookie|connection(uri|string|url)|mfa|encrypted|private[-_]?key|access[-_]?key|credential|card|cvc|ssn|recovery/i;

export const REDACTED = '[REDACTED]';

/** Deep-clones a value, replacing the value of any sensitive-looking key. Safe for structured logs. */
export function redactSensitiveData<T>(input: T, depth = 0): T {
  if (depth > 8) return REDACTED as unknown as T;
  if (Array.isArray(input)) return input.map((v) => redactSensitiveData(v, depth + 1)) as unknown as T;
  if (input && typeof input === 'object') {
    if (input instanceof Date) return input;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redactSensitiveData(value, depth + 1);
    }
    return out as T;
  }
  if (typeof input === 'string') {
    return input
      .replace(/(mongodb(\+srv)?|postgres(ql)?|mysql):\/\/([^:\s/]+):([^@\s]+)@/gi, '$1://$4:[REDACTED]@')
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/g, 'Bearer [REDACTED]') as unknown as T;
  }
  return input;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function secureCompare(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Stateless double-submit CSRF token bound to a session identifier. */
export function generateCsrfToken(sessionId: string, secret: string): string {
  const nonce = randomBytes(16).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${sessionId}.${nonce}`).digest('base64url');
  return `${nonce}.${sig}`;
}

export function verifyCsrfToken(token: string | undefined, sessionId: string, secret: string): boolean {
  if (!token) return false;
  const [nonce, sig] = token.split('.');
  if (!nonce || !sig) return false;
  const expected = createHmac('sha256', secret).update(`${sessionId}.${nonce}`).digest('base64url');
  return secureCompare(sig, expected);
}

/** Strips control characters and angle brackets from untrusted plain-text input. */
export function sanitizePlainText(input: string, maxLength = 4000): string {
  return input
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLength);
}

/** Minimal masking for display: "cb_live_abcd…wxyz". */
export function maskSecret(value: string, visible = 4): string {
  if (value.length <= visible * 2) return '•'.repeat(value.length);
  return `${value.slice(0, visible)}…${value.slice(-visible)}`;
}
