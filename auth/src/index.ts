import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { authenticator } from 'otplib';
import * as QRCode from 'qrcode';
import { createHash, randomBytes, randomInt } from 'crypto';
import { secureCompare, sha256Hex } from '@cloudbase/security';

export * from './rbac';

// ───────────────────────────── Passwords ─────────────────────────────

const BCRYPT_COST = 12;

export async function hashPassword(password: string, cost = BCRYPT_COST): Promise<string> {
  return bcrypt.hash(password, cost);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

// ───────────────────────────── JWT tokens ─────────────────────────────

export type TokenKind = 'access' | 'mfa-challenge';

export interface AccessTokenClaims {
  sub: string;
  sid: string;
  role: string;
  kind: 'access';
  /** Present only when a platform/super admin is impersonating a client session. */
  impBy?: string;
}

export interface MfaChallengeClaims {
  sub: string;
  kind: 'mfa-challenge';
}

const ISSUER = 'cloudbase';

export function signAccessToken(claims: Omit<AccessTokenClaims, 'kind'>, secret: string, ttlSeconds: number): string {
  return jwt.sign({ ...claims, kind: 'access' }, secret, { expiresIn: ttlSeconds, issuer: ISSUER, algorithm: 'HS256' });
}

export function signMfaChallenge(userId: string, secret: string, ttlSeconds = 300): string {
  return jwt.sign({ sub: userId, kind: 'mfa-challenge' }, secret, { expiresIn: ttlSeconds, issuer: ISSUER, algorithm: 'HS256' });
}

export function verifyAccessToken(token: string, secret: string): AccessTokenClaims {
  const payload = jwt.verify(token, secret, { issuer: ISSUER, algorithms: ['HS256'] }) as jwt.JwtPayload;
  if (payload.kind !== 'access' || !payload.sub || !payload.sid) throw new Error('Invalid token kind');
  return payload as unknown as AccessTokenClaims;
}

export function verifyMfaChallenge(token: string, secret: string): MfaChallengeClaims {
  const payload = jwt.verify(token, secret, { issuer: ISSUER, algorithms: ['HS256'] }) as jwt.JwtPayload;
  if (payload.kind !== 'mfa-challenge' || !payload.sub) throw new Error('Invalid token kind');
  return payload as unknown as MfaChallengeClaims;
}

/** Opaque refresh / verification tokens: random value, only the SHA-256 hash is persisted. */
export function generateOpaqueToken(bytes = 32): { token: string; hash: string } {
  const token = randomBytes(bytes).toString('base64url');
  return { token, hash: hashOpaqueToken(token) };
}

export function hashOpaqueToken(token: string): string {
  return sha256Hex(token);
}

// ───────────────────────────────── MFA ─────────────────────────────────

authenticator.options = { window: 1 };

export interface MfaSetup {
  secret: string;
  otpauthUrl: string;
  qrCodeDataUrl: string;
}

export async function generateMfaSetup(accountEmail: string, issuer = 'Cloudbase'): Promise<MfaSetup> {
  const secret = authenticator.generateSecret();
  const otpauthUrl = authenticator.keyuri(accountEmail, issuer, secret);
  const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);
  return { secret, otpauthUrl, qrCodeDataUrl };
}

export function verifyMfaToken(token: string, secret: string): boolean {
  try {
    return authenticator.check(token, secret);
  } catch {
    return false;
  }
}

export function generateMfaToken(secret: string): string {
  return authenticator.generate(secret);
}

export function generateRecoveryCodes(count = 8): { codes: string[]; hashes: string[] } {
  const codes = Array.from({ length: count }, () => {
    const part = () => randomInt(0, 0xffff).toString(16).padStart(4, '0');
    return `${part()}-${part()}-${part()}`;
  });
  return { codes, hashes: codes.map(hashRecoveryCode) };
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code.trim().toLowerCase()).digest('hex');
}

/** Returns the remaining hashes if the code matched (single-use), otherwise null. */
export function consumeRecoveryCode(code: string, hashes: string[]): string[] | null {
  const candidate = hashRecoveryCode(code);
  const index = hashes.findIndex((h) => secureCompare(h, candidate));
  if (index === -1) return null;
  return hashes.filter((_, i) => i !== index);
}

// ──────────────────────────────── API keys ────────────────────────────────

export interface GeneratedApiKey {
  /** Full secret. Display once, never persist. */
  rawKey: string;
  /** Non-secret identifier shown in the UI. */
  prefix: string;
  /** SHA-256 hash persisted for verification. */
  keyHash: string;
}

export const API_KEY_PREFIX = 'cb_live_';

export function generateApiKey(): GeneratedApiKey {
  const id = randomBytes(6).toString('hex'); // 12 chars, public identifier
  const secret = randomBytes(24).toString('base64url');
  const prefix = `${API_KEY_PREFIX}${id}`;
  const rawKey = `${prefix}_${secret}`;
  return { rawKey, prefix, keyHash: hashApiKey(rawKey) };
}

export function hashApiKey(rawKey: string): string {
  return sha256Hex(rawKey);
}

export function verifyApiKeyHash(rawKey: string, storedHash: string): boolean {
  return secureCompare(hashApiKey(rawKey), storedHash);
}

/** Extracts the public prefix from a raw key so the DB row can be located without scanning. */
export function apiKeyPrefixOf(rawKey: string): string | null {
  const match = /^(cb_live_[0-9a-f]{12})_[A-Za-z0-9_-]{20,}$/.exec(rawKey);
  return match ? match[1] : null;
}

export function scopesAllow(grantedScopes: readonly string[], required: string): boolean {
  return grantedScopes.includes(required);
}
