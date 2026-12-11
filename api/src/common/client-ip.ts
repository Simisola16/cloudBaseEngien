type HeaderMap = Record<string, string | string[] | undefined>;

function headerValue(headers: HeaderMap | undefined, key: string): string | undefined {
  if (!headers) return undefined;
  const val = headers[key.toLowerCase()];
  if (Array.isArray(val)) return val[0]?.trim();
  return typeof val === 'string' ? val.trim() : undefined;
}

function cleanIpToken(raw: string | undefined): string | null {
  if (!raw) return null;
  let token = raw.trim();
  if (!token) return null;
  // Strip IPv4-mapped IPv6 prefix
  token = token.replace(/^::ffff:/i, '');
  // Strip [ipv6]:port or ipv4:port if present
  if (token.startsWith('[')) {
    const end = token.indexOf(']');
    if (end > 1) token = token.slice(1, end);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(token)) {
    token = token.split(':')[0]!;
  }
  return token || null;
}

export function isPrivateOrLoopbackIp(ip: string | null): boolean {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost' || ip === '0.0.0.0') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  // Carrier-grade NAT 100.64.0.0/10
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  return false;
}

/**
 * Extracts the real public client IP across multi-hop cloud proxies (Cloudflare -> Render LB -> container).
 * Prefers authoritative edge headers (`cf-connecting-ip`, `true-client-ip`, `x-real-ip`), then scans
 * `x-forwarded-for` left-to-right for the first public (non-RFC1918) address before falling back to `rawIp`.
 */
export function extractClientIp(rawIp: string | undefined, headers?: HeaderMap): string | null {
  const candidates: string[] = [];

  for (const key of ['cf-connecting-ip', 'true-client-ip', 'x-real-ip']) {
    const val = cleanIpToken(headerValue(headers, key));
    if (val) candidates.push(val);
  }

  const xff = headerValue(headers, 'x-forwarded-for');
  if (xff) {
    for (const part of xff.split(',')) {
      const cleaned = cleanIpToken(part);
      if (cleaned) candidates.push(cleaned);
    }
  }

  const fallback = cleanIpToken(rawIp);
  if (fallback) candidates.push(fallback);

  const firstPublic = candidates.find((ip) => !isPrivateOrLoopbackIp(ip));
  return firstPublic ?? candidates[0] ?? null;
}
