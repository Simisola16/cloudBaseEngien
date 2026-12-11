import { extractClientIp, isPrivateOrLoopbackIp } from '../src/common/client-ip';

describe('extractClientIp (multi-hop proxy handling)', () => {
  it('prefers cf-connecting-ip over Render internal proxy IP', () => {
    const ip = extractClientIp('::ffff:10.196.72.5', {
      'cf-connecting-ip': '197.210.55.12',
      'x-forwarded-for': '197.210.55.12, 10.196.72.5',
    });
    expect(ip).toBe('197.210.55.12');
  });

  it('extracts leftmost public IP from x-forwarded-for when edge headers are absent', () => {
    const ip = extractClientIp('10.198.121.5', {
      'x-forwarded-for': '10.0.0.1, 41.58.120.44, 172.16.0.8, 10.198.121.5',
    });
    expect(ip).toBe('41.58.120.44');
  });

  it('prefers true-client-ip and strips port suffixes', () => {
    const ip = extractClientIp('10.196.72.5', {
      'true-client-ip': '102.89.40.19:54321',
    });
    expect(ip).toBe('102.89.40.19');
  });

  it('falls back to loopback in local dev when no public IP exists', () => {
    const ip = extractClientIp('::ffff:127.0.0.1', {});
    expect(ip).toBe('127.0.0.1');
    expect(isPrivateOrLoopbackIp(ip)).toBe(true);
  });

  it('identifies RFC1918 and CGNAT ranges as private', () => {
    expect(isPrivateOrLoopbackIp('10.196.72.5')).toBe(true);
    expect(isPrivateOrLoopbackIp('172.20.1.4')).toBe(true);
    expect(isPrivateOrLoopbackIp('192.168.1.25')).toBe(true);
    expect(isPrivateOrLoopbackIp('100.64.10.2')).toBe(true);
    expect(isPrivateOrLoopbackIp('197.210.55.12')).toBe(false);
  });
});
