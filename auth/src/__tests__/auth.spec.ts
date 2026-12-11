import {
  hashPassword,
  verifyPassword,
  signAccessToken,
  verifyAccessToken,
  signMfaChallenge,
  verifyMfaChallenge,
  generateOpaqueToken,
  hashOpaqueToken,
  verifyMfaToken,
  generateMfaToken,
  generateRecoveryCodes,
  consumeRecoveryCode,
  generateApiKey,
  verifyApiKeyHash,
  apiKeyPrefixOf,
  roleHasPermission,
  effectivePermissions,
  isPlatformAdmin,
  isPlatformStaff,
  assignableOrgRoles,
  permissionsForRole,
} from '../index';
import { authenticator } from 'otplib';

const SECRET = 'unit-test-secret-unit-test-secret-1234';

describe('passwords', () => {
  it('hashes and verifies', async () => {
    const hash = await hashPassword('Correct-Horse-9', 4);
    expect(hash).not.toContain('Correct-Horse-9');
    expect(await verifyPassword('Correct-Horse-9', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
  });
});

describe('tokens', () => {
  it('signs and verifies access tokens', () => {
    const token = signAccessToken({ sub: 'u1', sid: 's1', role: 'CUSTOMER' }, SECRET, 60);
    const claims = verifyAccessToken(token, SECRET);
    expect(claims.sub).toBe('u1');
    expect(claims.sid).toBe('s1');
  });

  it('rejects tokens signed with another secret', () => {
    const token = signAccessToken({ sub: 'u1', sid: 's1', role: 'CUSTOMER' }, SECRET, 60);
    expect(() => verifyAccessToken(token, 'a-different-secret-a-different-secret!')).toThrow();
  });

  it('rejects expired tokens', () => {
    const token = signAccessToken({ sub: 'u1', sid: 's1', role: 'CUSTOMER' }, SECRET, -10);
    expect(() => verifyAccessToken(token, SECRET)).toThrow();
  });

  it('does not accept an MFA challenge as an access token (and vice versa)', () => {
    const challenge = signMfaChallenge('u1', SECRET);
    expect(() => verifyAccessToken(challenge, SECRET)).toThrow();
    const access = signAccessToken({ sub: 'u1', sid: 's1', role: 'CUSTOMER' }, SECRET, 60);
    expect(() => verifyMfaChallenge(access, SECRET)).toThrow();
    expect(verifyMfaChallenge(challenge, SECRET).sub).toBe('u1');
  });

  it('generates opaque tokens with matching hashes', () => {
    const { token, hash } = generateOpaqueToken();
    expect(hashOpaqueToken(token)).toBe(hash);
    expect(token).not.toBe(hash);
  });
});

describe('MFA', () => {
  it('verifies valid TOTP and rejects invalid ones', () => {
    const secret = authenticator.generateSecret();
    expect(verifyMfaToken(generateMfaToken(secret), secret)).toBe(true);
    expect(verifyMfaToken('000000', secret) || verifyMfaToken('999999', secret)).toBe(false);
  });

  it('consumes recovery codes only once', () => {
    const { codes, hashes } = generateRecoveryCodes(4);
    const remaining = consumeRecoveryCode(codes[0], hashes);
    expect(remaining).toHaveLength(3);
    expect(consumeRecoveryCode(codes[0], remaining as string[])).toBeNull();
    expect(consumeRecoveryCode('nope', hashes)).toBeNull();
  });
});

describe('API keys', () => {
  it('generates keys whose raw value is verifiable but not stored', () => {
    const key = generateApiKey();
    expect(key.rawKey.startsWith('cb_live_')).toBe(true);
    expect(key.keyHash).not.toContain(key.rawKey);
    expect(verifyApiKeyHash(key.rawKey, key.keyHash)).toBe(true);
    expect(verifyApiKeyHash(key.rawKey + 'x', key.keyHash)).toBe(false);
    expect(apiKeyPrefixOf(key.rawKey)).toBe(key.prefix);
    expect(apiKeyPrefixOf('garbage')).toBeNull();
  });
});

describe('RBAC', () => {
  it('limits customers to read-only and developers to write without billing', () => {
    expect(roleHasPermission('CUSTOMER', 'databases:read')).toBe(true);
    expect(roleHasPermission('CUSTOMER', 'databases:write')).toBe(false);
    expect(roleHasPermission('DEVELOPER', 'databases:write')).toBe(true);
    expect(roleHasPermission('DEVELOPER', 'databases:delete')).toBe(false);
    expect(roleHasPermission('DEVELOPER', 'billing:write')).toBe(false);
  });

  it('gives owners billing writes and admins no billing writes', () => {
    expect(roleHasPermission('ORGANIZATION_OWNER', 'billing:write')).toBe(true);
    expect(roleHasPermission('ORGANIZATION_ADMIN', 'billing:write')).toBe(false);
    expect(roleHasPermission('BILLING_MANAGER', 'billing:write')).toBe(true);
    expect(roleHasPermission('BILLING_MANAGER', 'databases:write')).toBe(false);
  });

  it('reserves credential and super-admin permissions for SUPER_ADMIN', () => {
    expect(roleHasPermission('PLATFORM_ADMIN', 'admin:credentials')).toBe(false);
    expect(roleHasPermission('PLATFORM_ADMIN', 'admin:super')).toBe(false);
    expect(roleHasPermission('SUPER_ADMIN', 'admin:credentials')).toBe(true);
    expect(roleHasPermission('SUPER_ADMIN', 'admin:super')).toBe(true);
    for (const role of ['CUSTOMER', 'DEVELOPER', 'ORGANIZATION_OWNER', 'BILLING_MANAGER'] as const) {
      expect(permissionsForRole(role).some((p) => p.startsWith('admin:'))).toBe(false);
    }
  });

  it('combines platform and tenant roles', () => {
    const perms = effectivePermissions('CUSTOMER', 'ORGANIZATION_ADMIN');
    expect(perms.has('team:write')).toBe(true);
    expect(perms.has('admin:read')).toBe(false);
  });

  it('classifies staff', () => {
    expect(isPlatformStaff('SUPPORT_AGENT')).toBe(true);
    expect(isPlatformAdmin('SUPPORT_AGENT')).toBe(false);
    expect(isPlatformAdmin('SUPER_ADMIN')).toBe(true);
    expect(isPlatformStaff('CUSTOMER')).toBe(false);
  });

  it('restricts role assignment so admins cannot mint owners', () => {
    expect(assignableOrgRoles('ORGANIZATION_ADMIN')).not.toContain('ORGANIZATION_OWNER');
    expect(assignableOrgRoles('ORGANIZATION_ADMIN')).not.toContain('ORGANIZATION_ADMIN');
    expect(assignableOrgRoles('DEVELOPER')).toEqual([]);
  });
});
