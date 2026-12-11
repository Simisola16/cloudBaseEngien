import {
  SecretCipher,
  redactSensitiveData,
  generateCsrfToken,
  verifyCsrfToken,
  sanitizePlainText,
  secureCompare,
  sha256Hex,
  REDACTED,
} from '../index';

describe('SecretCipher', () => {
  const cipher = new SecretCipher('a-very-long-test-master-key-for-unit-tests');

  it('round-trips secrets', () => {
    const encrypted = cipher.encryptSecret('super-secret-value');
    expect(encrypted).not.toContain('super-secret-value');
    expect(cipher.decryptSecret(encrypted)).toBe('super-secret-value');
  });

  it('uses a unique IV per encryption', () => {
    expect(cipher.encryptSecret('same')).not.toEqual(cipher.encryptSecret('same'));
  });

  it('round-trips JSON', () => {
    const payload = { clientId: 'id', clientSecret: 's3cr3t' };
    expect(cipher.decryptJson(cipher.encryptJson(payload))).toEqual(payload);
  });

  it('rejects tampered ciphertext', () => {
    const encrypted = cipher.encryptSecret('value');
    const parts = encrypted.split(':');
    const buf = Buffer.from(parts[3], 'base64');
    buf[0] = buf[0] ^ 0xff;
    parts[3] = buf.toString('base64');
    expect(() => cipher.decryptSecret(parts.join(':'))).toThrow();
  });

  it('rejects a different key', () => {
    const other = new SecretCipher('another-completely-different-master-key');
    expect(() => other.decryptSecret(cipher.encryptSecret('value'))).toThrow();
  });

  it('rejects malformed payloads and short keys', () => {
    expect(() => cipher.decryptSecret('garbage')).toThrow('Malformed');
    expect(() => new SecretCipher('short')).toThrow();
  });
});

describe('redactSensitiveData', () => {
  it('redacts sensitive keys deeply', () => {
    const out = redactSensitiveData({
      email: 'a@b.com',
      password: 'hunter2',
      nested: { authorization: 'Bearer abc.def', clientSecret: 'x', safe: 1 },
      list: [{ apiKey: 'k' }],
    });
    expect(out.email).toBe('a@b.com');
    expect(out.password).toBe(REDACTED);
    expect(out.nested.authorization).toBe(REDACTED);
    expect(out.nested.clientSecret).toBe(REDACTED);
    expect(out.nested.safe).toBe(1);
    expect(out.list[0].apiKey).toBe(REDACTED);
  });

  it('redacts credentials embedded in connection strings and bearer tokens', () => {
    const out = redactSensitiveData({ note: 'connect mongodb+srv://user:pa55@cluster0.example.net/db with Bearer abc123' });
    expect(out.note).not.toContain('pa55');
    expect(out.note).not.toContain('abc123');
  });
});

describe('CSRF', () => {
  it('verifies tokens bound to the session', () => {
    const token = generateCsrfToken('session-1', 'csrf-secret');
    expect(verifyCsrfToken(token, 'session-1', 'csrf-secret')).toBe(true);
    expect(verifyCsrfToken(token, 'session-2', 'csrf-secret')).toBe(false);
    expect(verifyCsrfToken(undefined, 'session-1', 'csrf-secret')).toBe(false);
    expect(verifyCsrfToken('bad', 'session-1', 'csrf-secret')).toBe(false);
  });
});

describe('helpers', () => {
  it('sanitizes plain text', () => {
    expect(sanitizePlainText('<script>alert(1)</script>\u0000hi')).toBe('scriptalert(1)/scripthi');
  });
  it('compares securely', () => {
    expect(secureCompare('abc', 'abc')).toBe(true);
    expect(secureCompare('abc', 'abd')).toBe(false);
    expect(secureCompare('abc', 'abcd')).toBe(false);
  });
  it('hashes with sha256', () => {
    expect(sha256Hex('a')).toHaveLength(64);
  });
});
