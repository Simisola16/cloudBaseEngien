import { randomBytes, randomUUID } from 'crypto';

/**
 * Production Contabo REST API v1 Client (OAuth2 password grant + /v1/compute/instances + /v1/secrets).
 * Supports automated Linux & Windows Cloud VPS provisioning, live OS image resolution,
 * power actions (start / stop / restart), OS reinstall with fresh encrypted password, and contract cancellation.
 * Never logs or exposes OAuth2 secrets or passwords in error messages.
 */

export class ContaboApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode?: number,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'ContaboApiError';
  }
}

export interface ContaboCatalogOs {
  code: string;
  name: string;
  family: 'LINUX' | 'WINDOWS';
  description: string;
  /** Case-insensitive matchers against Contabo's standard OS image names. */
  matchPatterns: RegExp[];
}

export interface ContaboCatalogRegion {
  code: string;
  name: string;
  country: string;
  continent: string;
}

export const CURATED_VPS_OPERATING_SYSTEMS: ContaboCatalogOs[] = [
  {
    code: 'ubuntu-24.04',
    name: 'Ubuntu 24.04 LTS x64',
    family: 'LINUX',
    description: 'Latest Ubuntu long-term support release — ideal for web apps, Docker, and production APIs.',
    matchPatterns: [/ubuntu\s*24\.04\s*lts/i, /ubuntu\s*24\.04/i],
  },
  {
    code: 'ubuntu-22.04',
    name: 'Ubuntu 22.04 LTS x64',
    family: 'LINUX',
    description: 'Battle-tested Ubuntu 22.04 LTS with broad software compatibility.',
    matchPatterns: [/ubuntu\s*22\.04\s*lts/i, /ubuntu\s*22\.04/i],
  },
  {
    code: 'debian-12',
    name: 'Debian 12 x64 (Bookworm)',
    family: 'LINUX',
    description: 'Lightweight, rock-solid Debian Linux with minimal overhead.',
    matchPatterns: [/debian\s*12\b/i],
  },
  {
    code: 'rocky-9',
    name: 'Rocky Linux 9 x64',
    family: 'LINUX',
    description: 'Enterprise-grade RHEL-compatible Linux server distribution.',
    matchPatterns: [/rocky\s*linux\s*9/i],
  },
  {
    code: 'alma-9',
    name: 'AlmaLinux 9 x64',
    family: 'LINUX',
    description: 'Binary-compatible RHEL 9 downstream server operating system.',
    matchPatterns: [/almalinux\s*9/i],
  },
  {
    code: 'windows-2022',
    name: 'Windows Server 2022 Standard x64',
    family: 'WINDOWS',
    description: 'Licensed Windows Server 2022 with full Administrator Remote Desktop (RDP) access.',
    matchPatterns: [/windows\s*(server\s*)?2022\s*standard/i, /windows\s*2022\s*x64/i],
  },
  {
    code: 'windows-2025',
    name: 'Windows Server 2025 Standard x64',
    family: 'WINDOWS',
    description: 'Latest licensed Windows Server 2025 with Administrator Remote Desktop (RDP) access.',
    matchPatterns: [/windows\s*(server\s*)?2025\s*standard/i, /windows\s*2025\s*x64/i],
  },
];

export const CONTABO_VPS_REGIONS: ContaboCatalogRegion[] = [
  { code: 'EU', name: 'European Union (Germany)', country: 'DE', continent: 'Europe' },
  { code: 'UK', name: 'United Kingdom (London)', country: 'GB', continent: 'Europe' },
  { code: 'US-central', name: 'United States (Central)', country: 'US', continent: 'North America' },
  { code: 'US-east', name: 'United States (East)', country: 'US', continent: 'North America' },
  { code: 'US-west', name: 'United States (West)', country: 'US', continent: 'North America' },
  { code: 'SIN', name: 'Singapore', country: 'SG', continent: 'Asia-Pacific' },
  { code: 'JPN', name: 'Tokyo, Japan', country: 'JP', continent: 'Asia-Pacific' },
  { code: 'AUS', name: 'Sydney, Australia', country: 'AU', continent: 'Asia-Pacific' },
];

const REGION_TO_CONTABO: Record<string, string> = {
  eu: 'EU',
  fra: 'EU',
  ams: 'EU',
  uk: 'UK',
  lhr: 'UK',
  'us-central': 'US-central',
  dfw: 'US-central',
  ord: 'US-central',
  'us-east': 'US-east',
  ewr: 'US-east',
  mia: 'US-east',
  'us-west': 'US-west',
  lax: 'US-west',
  sea: 'US-west',
  sin: 'SIN',
  sgp: 'SIN',
  jpn: 'JPN',
  nrt: 'JPN',
  aus: 'AUS',
  syd: 'AUS',
};

export interface ContaboVpsPackagePreset {
  productId: string;
  label: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  bandwidthGb: number;
}

export const CONTABO_VPS_PACKAGES: ContaboVpsPackagePreset[] = [
  // Cloud VPS (Standard SSD)
  { productId: 'V153', label: 'Cloud VPS 4', vcpu: 4, ramMb: 8192, diskGb: 100, bandwidthGb: 200 },
  { productId: 'V154', label: 'Cloud VPS 6', vcpu: 6, ramMb: 12288, diskGb: 200, bandwidthGb: 300 },
  { productId: 'V155', label: 'Cloud VPS 8', vcpu: 8, ramMb: 24576, diskGb: 300, bandwidthGb: 500 },
  { productId: 'V156', label: 'Cloud VPS 12', vcpu: 12, ramMb: 49152, diskGb: 400, bandwidthGb: 750 },
  { productId: 'V157', label: 'Cloud VPS 16', vcpu: 16, ramMb: 65536, diskGb: 500, bandwidthGb: 900 },
  { productId: 'V158', label: 'Cloud VPS 18', vcpu: 18, ramMb: 98304, diskGb: 600, bandwidthGb: 1000 },
  // Cloud VPS Plus (AMD EPYC · NVMe)
  { productId: 'V159', label: 'Cloud VPS Plus 4', vcpu: 4, ramMb: 8192, diskGb: 150, bandwidthGb: 200 },
  { productId: 'V160', label: 'Cloud VPS Plus 6', vcpu: 6, ramMb: 12288, diskGb: 300, bandwidthGb: 300 },
  { productId: 'V161', label: 'Cloud VPS Plus 8', vcpu: 8, ramMb: 24576, diskGb: 450, bandwidthGb: 500 },
  { productId: 'V162', label: 'Cloud VPS Plus 12', vcpu: 12, ramMb: 49152, diskGb: 600, bandwidthGb: 750 },
  { productId: 'V163', label: 'Cloud VPS Plus 16', vcpu: 16, ramMb: 65536, diskGb: 750, bandwidthGb: 900 },
  { productId: 'V164', label: 'Cloud VPS Plus 18', vcpu: 18, ramMb: 98304, diskGb: 900, bandwidthGb: 1000 },
  // Storage VPS (High-Capacity SSD)
  { productId: 'V93', label: 'VPS 10 Storage', vcpu: 2, ramMb: 4096, diskGb: 300, bandwidthGb: 200 },
  { productId: 'V96', label: 'VPS 20 Storage', vcpu: 3, ramMb: 8192, diskGb: 400, bandwidthGb: 200 },
  { productId: 'V99', label: 'VPS 30 Storage', vcpu: 6, ramMb: 18432, diskGb: 1000, bandwidthGb: 300 },
  { productId: 'V102', label: 'VPS 40 Storage', vcpu: 8, ramMb: 30720, diskGb: 1200, bandwidthGb: 500 },
  { productId: 'V105', label: 'VPS 50 Storage', vcpu: 14, ramMb: 51200, diskGb: 1400, bandwidthGb: 750 },
  // Cloud VDS (Dedicated Physical Cores · NVMe)
  { productId: 'V8', label: 'VDS S', vcpu: 6, ramMb: 24576, diskGb: 180, bandwidthGb: 500 },
  { productId: 'V9', label: 'VDS M', vcpu: 8, ramMb: 32768, diskGb: 240, bandwidthGb: 500 },
  { productId: 'V10', label: 'VDS L', vcpu: 12, ramMb: 49152, diskGb: 360, bandwidthGb: 1000 },
  { productId: 'V11', label: 'VDS XL', vcpu: 16, ramMb: 65536, diskGb: 480, bandwidthGb: 1000 },
  { productId: 'V16', label: 'VDS XXL', vcpu: 24, ramMb: 98304, diskGb: 720, bandwidthGb: 1000 },
];

const CONTABO_EXACT_IMAGE_NAMES: Record<string, string[]> = {
  'ubuntu-24.04': ['ubuntu-24.04'],
  'ubuntu-22.04': ['ubuntu-22.04'],
  'debian-12': ['debian-12'],
  'rocky-9': ['rockylinux-9', 'rocky-9'],
  'alma-9': ['almalinux-9', 'alma-9'],
  'windows-2022': ['windows-server-2022-se'],
  'windows-2025': ['windows-server-2025-se'],
};

const PAID_ADDON_IMAGE_RE = /(cpanel|plesk|cuda|docker|webmin|cloudpanel|ispconfig)/i;

const LEGACY_SLUG_TO_CONTABO_PRODUCT: Record<string, string> = {
  'vc2-1c-1gb': 'V153',
  'vc2-1c-2gb': 'V153',
  'vc2-2c-4gb': 'V153',
  'vc2-4c-8gb': 'V153',
  'vc2-6c-16gb': 'V155',
  'vc2-8c-32gb': 'V156',
  'vc2-16c-64gb': 'V157',
};

export function mapRegionToContabo(regionCode: string): string {
  const key = regionCode.trim().toLowerCase();
  return REGION_TO_CONTABO[key] ?? 'EU';
}

export function resolveCatalogRegionFromContabo(
  rawRegion: string,
  fallbackName?: string | null,
): { code: string; name: string } {
  const trimmed = rawRegion.trim();
  const key = trimmed.toLowerCase();
  const canonicalCode = REGION_TO_CONTABO[key] ?? trimmed;
  const match = CONTABO_VPS_REGIONS.find(
    (r) => r.code.toLowerCase() === key || r.code.toLowerCase() === canonicalCode.toLowerCase(),
  );
  if (match) {
    return { code: match.code, name: match.name };
  }
  const cleanFallback = fallbackName?.trim();
  return {
    code: trimmed || 'EU',
    name: cleanFallback || trimmed || 'European Union (Germany)',
  };
}

export function mapPlanToContaboProductId(planIdOrSlug: string, vcpu?: number): string {
  const trimmed = planIdOrSlug.trim();
  if (/^V\d+$/i.test(trimmed)) return trimmed.toUpperCase();
  if (LEGACY_SLUG_TO_CONTABO_PRODUCT[trimmed.toLowerCase()]) {
    return LEGACY_SLUG_TO_CONTABO_PRODUCT[trimmed.toLowerCase()];
  }
  if (vcpu != null) {
    if (vcpu >= 16) return 'V157';
    if (vcpu >= 12) return 'V156';
    if (vcpu >= 8) return 'V155';
    if (vcpu >= 6) return 'V154';
  }
  return 'V153';
}

/** Contabo displayName strictly allows letters, numbers, spaces, and hyphens (-), max 64 chars. */
export function sanitizeContaboDisplayName(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9 -]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/-{2,}/g, '-')
    .trim()
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .trim();
  return cleaned || 'database-orbit-vps';
}

export function buildWhiteLabelLinuxUserData(
  hostname?: string,
  customUsername?: string,
  password?: string,
): string {
  const safeHost = (hostname || 'orbit-vps')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'orbit-vps';

  const normalizedUser = customUsername?.trim().toLowerCase();
  const needsCustomLinuxUser = Boolean(
    normalizedUser && normalizedUser !== 'root' && normalizedUser !== 'admin' && /^[a-z][a-z0-9_-]{2,31}$/.test(normalizedUser),
  );

  const runcmdLines: string[] = [
    '  - rm -f /etc/update-motd.d/*contabo* 2>/dev/null || true',
    `  - hostnamectl set-hostname ${safeHost} 2>/dev/null || true`,
  ];

  if (needsCustomLinuxUser && normalizedUser) {
    runcmdLines.push(
      `  - id -u ${normalizedUser} >/dev/null 2>&1 || useradd -m -s /bin/bash ${normalizedUser}`,
      `  - usermod -aG sudo ${normalizedUser} 2>/dev/null || usermod -aG wheel ${normalizedUser} 2>/dev/null || true`,
      `  - printf '%s\\n' '${normalizedUser} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-orbit-admin && chmod 0440 /etc/sudoers.d/90-orbit-admin`,
    );
    if (password) {
      const b64 = Buffer.from(`${normalizedUser}:${password}\n`, 'utf8').toString('base64');
      runcmdLines.push(`  - printf '%s' '${b64}' | base64 -d | chpasswd`);
    }
  }

  runcmdLines.push(
    `  - sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config 2>/dev/null || true`,
    '  - systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true',
  );

  return [
    '#cloud-config',
    `hostname: ${safeHost}`,
    'manage_etc_hosts: true',
    'write_files:',
    '  - path: /etc/motd',
    "    permissions: '0644'",
    '    content: |',
    '',
    '      ============================================================',
    '        Database Orbit Cloud — Dedicated Virtual Private Server',
    '      ============================================================',
    '        Welcome! Manage power controls, OS reinstalls, billing,',
    '        and 24/7 support at https://databaseorbit.com/dashboard',
    '      ============================================================',
    '',
    'runcmd:',
    ...runcmdLines,
    '',
  ].join('\n');
}

export function buildWindowsCustomUserData(customUsername: string, password: string): string {
  const safeUser = customUsername.trim().toLowerCase();
  const pwB64 = Buffer.from(password, 'utf8').toString('base64');
  return [
    '#ps1_sysnative',
    '$ErrorActionPreference = "SilentlyContinue"',
    `$pw = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("${pwB64}"))`,
    '$sec = ConvertTo-SecureString $pw -AsPlainText -Force',
    `if (-not (Get-LocalUser -Name "${safeUser}" -ErrorAction SilentlyContinue)) {`,
    `  New-LocalUser -Name "${safeUser}" -Password $sec -FullName "${safeUser}" -PasswordNeverExpires`,
    '} else {',
    `  Set-LocalUser -Name "${safeUser}" -Password $sec`,
    '}',
    `Add-LocalGroupMember -Group "Administrators" -Member "${safeUser}"`,
    `Add-LocalGroupMember -Group "Remote Desktop Users" -Member "${safeUser}"`,
    '',
  ].join('\n');
}

const RESERVED_VPS_USERNAMES = new Set([
  'daemon',
  'bin',
  'sys',
  'sync',
  'games',
  'man',
  'lp',
  'mail',
  'news',
  'uucp',
  'proxy',
  'www-data',
  'backup',
  'nobody',
  'sshd',
  'system',
  'guest',
  'krbtgt',
  'postgres',
  'mysql',
  'mongodb',
  'defaultaccount',
  'wdagutilityaccount',
]);

/**
 * Validates a customer-chosen VPS login username (default: "admin").
 * Returns null if valid, or a clear user-facing error message otherwise.
 */
export function validateVpsUsername(raw: string): string | null {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (clean.length < 3 || clean.length > 32) {
    return 'Username must be between 3 and 32 characters long.';
  }
  if (!/^[a-z][a-z0-9_-]{2,31}$/.test(clean)) {
    return 'Username must start with a letter and use only lowercase letters, numbers, hyphens, or underscores.';
  }
  if (RESERVED_VPS_USERNAMES.has(clean)) {
    return `Username "${clean}" is reserved by the operating system. Please choose another username.`;
  }
  return null;
}

export function generateStrongVpsPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#%^&*-_+=';
  const all = upper + lower + digits + symbols;
  const bytes = randomBytes(20);
  const chars: string[] = [
    upper[bytes[0] % upper.length],
    lower[bytes[1] % lower.length],
    digits[bytes[2] % digits.length],
    symbols[bytes[3] % symbols.length],
  ];
  for (let i = 4; i < 18; i++) {
    chars.push(all[bytes[i] % all.length]);
  }
  // Fisher-Yates shuffle using remaining entropy
  for (let i = chars.length - 1; i > 0; i--) {
    const j = bytes[i % bytes.length] % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

/**
 * Validates a customer-supplied root / Administrator VPS password for both Linux & Windows Server.
 * Returns null when valid, or a clear user-facing error message otherwise.
 */
export function validateVpsRootPassword(password: string): string | null {
  if (typeof password !== 'string' || password.length < 10) {
    return 'Server password must be at least 10 characters long.';
  }
  if (password.length > 64) {
    return 'Server password must be 64 characters or fewer.';
  }
  if (/\s/.test(password)) {
    return 'Server password cannot contain spaces.';
  }
  if (!/^[\x21-\x7E]+$/.test(password)) {
    return 'Server password must use standard printable ASCII characters only.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Server password must include at least one uppercase letter (A-Z).';
  }
  if (!/[a-z]/.test(password)) {
    return 'Server password must include at least one lowercase letter (a-z).';
  }
  if (!/\d/.test(password)) {
    return 'Server password must include at least one number (0-9).';
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return 'Server password must include at least one symbol (e.g. !@#$%^&*).';
  }
  return null;
}

export interface ContaboRemoteImage {
  imageId: string;
  name: string;
  osType: string;
  version: string;
  standardImage: boolean;
}

export interface ContaboRemoteInstance {
  instanceId: string;
  displayName: string;
  productId: string;
  region: string;
  regionName?: string | null;
  imageId: string;
  status: string; // 'running' | 'stopped' | 'provisioning' | 'installing' | 'error' | 'unknown'
  mainIp: string | null;
  defaultUser: string;
  generatedPassword?: string | null;
}

export interface ContaboClientOptions {
  clientId?: string;
  clientSecret?: string;
  apiUser?: string;
  apiPassword?: string;
  authUrl?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class ContaboClient {
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private readonly apiUser?: string;
  private readonly apiPassword?: string;
  private readonly authUrl: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  private cachedToken: { token: string; expiresAt: number } | null = null;
  private cachedImages: { fetchedAt: number; items: ContaboRemoteImage[] } | null = null;

  constructor(options: ContaboClientOptions = {}) {
    this.clientId = options.clientId?.trim() || undefined;
    this.clientSecret = options.clientSecret?.trim() || undefined;
    this.apiUser = options.apiUser?.trim() || undefined;
    this.apiPassword = options.apiPassword?.trim() || undefined;
    this.authUrl =
      options.authUrl ?? 'https://auth.contabo.com/auth/realms/contabo/protocol/openid-connect/token';
    this.baseUrl = (options.baseUrl ?? 'https://api.contabo.com/v1').replace(/\/$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 25_000;
  }

  get isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.apiUser && this.apiPassword);
  }

  private assertConfigured(): { clientId: string; clientSecret: string; apiUser: string; apiPassword: string } {
    if (!this.clientId || !this.clientSecret || !this.apiUser || !this.apiPassword) {
      throw new ContaboApiError(
        'CONTABO_UNCONFIGURED',
        'Contabo API credentials (CONTABO_CLIENT_ID, CONTABO_CLIENT_SECRET, CONTABO_API_USER, CONTABO_API_PASSWORD) are not configured yet.',
        503,
        false,
      );
    }
    return {
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      apiUser: this.apiUser,
      apiPassword: this.apiPassword,
    };
  }

  private async getAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAt > now + 30_000) {
      return this.cachedToken.token;
    }
    const creds = this.assertConfigured();
    const form = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      username: creds.apiUser,
      password: creds.apiPassword,
      grant_type: 'password',
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(this.authUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
        signal: controller.signal,
      });
      const text = await res.text();
      let json: Record<string, any> = {};
      if (text) {
        try {
          json = JSON.parse(text) as Record<string, any>;
        } catch {
          json = { error_description: text.slice(0, 200) };
        }
      }
      if (!res.ok || !json.access_token) {
        const msg =
          (typeof json.error_description === 'string' && json.error_description) ||
          (typeof json.error === 'string' && json.error) ||
          `Contabo OAuth2 authentication failed (HTTP ${res.status})`;
        throw new ContaboApiError('CONTABO_AUTH_FAILED', msg, res.status, false);
      }
      const expiresIn = Math.max(60, Number(json.expires_in ?? 300));
      this.cachedToken = {
        token: String(json.access_token),
        expiresAt: now + expiresIn * 1000,
      };
      return this.cachedToken.token;
    } catch (err) {
      if (err instanceof ContaboApiError) throw err;
      throw new ContaboApiError(
        'CONTABO_AUTH_NETWORK_ERROR',
        (err as Error).message || 'Could not reach Contabo authentication server.',
        502,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async request<T>(
    path: string,
    init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown } = {},
    retriedAuth = false,
  ): Promise<T> {
    const token = await this.getAccessToken(retriedAuth);
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(url, {
        method: init.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'x-request-id': randomUUID(),
          Accept: 'application/json',
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });

      if (res.status === 401 && !retriedAuth) {
        this.cachedToken = null;
        return this.request<T>(path, init, true);
      }

      if (res.status === 204) {
        return undefined as unknown as T;
      }

      const rawText = await res.text();
      let json: Record<string, any> = {};
      if (rawText) {
        try {
          json = JSON.parse(rawText) as Record<string, any>;
        } catch {
          json = { message: rawText.slice(0, 300) };
        }
      }

      if (!res.ok) {
        const arrayMsg = Array.isArray(json.message)
          ? json.message.map((m) => String(m ?? '').trim()).filter(Boolean).join('; ')
          : '';
        const msg =
          arrayMsg ||
          (typeof json.message === 'string' && json.message) ||
          (typeof json.error === 'string' && json.error) ||
          `Contabo API returned HTTP ${res.status}`;
        const retryable = res.status === 429 || res.status >= 500;
        const code =
          res.status === 401 || res.status === 403
            ? 'CONTABO_AUTH_FAILED'
            : res.status === 404
              ? 'CONTABO_NOT_FOUND'
              : res.status === 429
                ? 'CONTABO_RATE_LIMITED'
                : 'CONTABO_API_ERROR';
        throw new ContaboApiError(code, msg, res.status, retryable);
      }

      return json as T;
    } catch (err) {
      if (err instanceof ContaboApiError) throw err;
      const isAbort = (err as Error)?.name === 'AbortError';
      throw new ContaboApiError(
        isAbort ? 'CONTABO_TIMEOUT' : 'CONTABO_NETWORK_ERROR',
        isAbort ? 'Contabo API request timed out.' : (err as Error).message || 'Contabo API request failed.',
        502,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private normalizeInstance(raw: Record<string, any>, generatedPassword?: string | null): ContaboRemoteInstance {
    const v4 = raw.ipConfig?.v4?.ip;
    const ip = typeof v4 === 'string' && v4 !== '0.0.0.0' && v4.trim() ? v4.trim() : null;
    const rawRegionName = typeof raw.regionName === 'string' && raw.regionName.trim() ? raw.regionName.trim() : null;
    return {
      instanceId: String(raw.instanceId ?? raw.id ?? ''),
      displayName: String(raw.displayName ?? raw.name ?? ''),
      productId: String(raw.productId ?? ''),
      region: String(raw.region ?? '').trim(),
      regionName: rawRegionName,
      imageId: String(raw.imageId ?? ''),
      status: String(raw.status ?? 'provisioning').toLowerCase(),
      mainIp: ip,
      defaultUser: String(raw.defaultUser ?? 'root'),
      ...(generatedPassword !== undefined ? { generatedPassword } : {}),
    };
  }

  /** Verifies live OAuth2 + Compute API access and returns active account metadata. */
  async testConnection(): Promise<{ accountName: string; totalInstances: number }> {
    const res = await this.request<{ data?: unknown[]; _pagination?: { totalElements?: number } }>(
      '/compute/instances?size=1',
    );
    const totalInstances = Number(res._pagination?.totalElements ?? (Array.isArray(res.data) ? res.data.length : 0));
    return {
      accountName: this.apiUser ?? 'Contabo API',
      totalInstances: Number.isFinite(totalInstances) ? totalInstances : 0,
    };
  }

  async listStandardImages(): Promise<ContaboRemoteImage[]> {
    const now = Date.now();
    if (this.cachedImages && now - this.cachedImages.fetchedAt < 60 * 60 * 1000) {
      return this.cachedImages.items;
    }
    const res = await this.request<{ data?: Array<Record<string, any>> }>(
      '/compute/images?size=100&standardImage=true',
    );
    const items: ContaboRemoteImage[] = (Array.isArray(res.data) ? res.data : []).map((img) => ({
      imageId: String(img.imageId ?? ''),
      name: String(img.name ?? ''),
      osType: String(img.osType ?? ''),
      version: String(img.version ?? ''),
      standardImage: Boolean(img.standardImage ?? true),
    }));
    this.cachedImages = { fetchedAt: now, items };
    return items;
  }

  /** Resolves a curated OS code (e.g. `ubuntu-24.04` or `windows-2022`) to Contabo's clean base OS image UUID (never paid cPanel/Plesk add-ons). */
  async resolveImageId(osCode: string): Promise<{ os: ContaboCatalogOs; imageId: string }> {
    const os = CURATED_VPS_OPERATING_SYSTEMS.find((o) => o.code === osCode);
    if (!os) {
      throw new ContaboApiError('INVALID_OS', `Unsupported operating system "${osCode}".`, 400, false);
    }
    const images = await this.listStandardImages();

    // 1. Exact Contabo standard base-image slug match (e.g. "ubuntu-24.04", "windows-server-2025-se")
    const exactSlugs = CONTABO_EXACT_IMAGE_NAMES[osCode] ?? [];
    for (const slug of exactSlugs) {
      const exactHit = images.find((img) => img.name.trim().toLowerCase() === slug);
      if (exactHit?.imageId) {
        return { os, imageId: exactHit.imageId };
      }
    }

    // 2. Clean non-panel pattern match (normalizing hyphens/underscores to spaces; excluding cPanel/Plesk/CUDA add-ons)
    const cleanImages = images.filter((img) => !PAID_ADDON_IMAGE_RE.test(img.name));
    const normalize = (img: ContaboRemoteImage) =>
      `${img.name} ${img.version}`.replace(/[-_]+/g, ' ').replace(/\bse\b/gi, 'standard');

    for (const pattern of os.matchPatterns) {
      const hit = cleanImages.find((img) => pattern.test(normalize(img)));
      if (hit?.imageId) {
        return { os, imageId: hit.imageId };
      }
    }

    // 3. Clean family fallback (never accidentally select a cPanel/Plesk add-on image)
    const cleanFallback = cleanImages.find((img) =>
      os.family === 'WINDOWS' ? /windows/i.test(img.osType || img.name) : /ubuntu/i.test(img.name),
    );
    if (cleanFallback?.imageId) {
      return { os, imageId: cleanFallback.imageId };
    }

    const fallback = images.find((img) =>
      os.family === 'WINDOWS' ? /windows/i.test(img.osType || img.name) : /ubuntu/i.test(img.name),
    );
    if (fallback?.imageId) {
      return { os, imageId: fallback.imageId };
    }
    throw new ContaboApiError(
      'CONTABO_IMAGE_NOT_FOUND',
      `Could not find an active Contabo OS image matching "${os.name}".`,
      404,
      false,
    );
  }

  /** Creates a password secret in Contabo Secrets API and returns its numeric secretId. */
  async createPasswordSecret(name: string, password: string): Promise<number> {
    const res = await this.request<{ data?: Array<{ secretId?: number }> }>('/secrets', {
      method: 'POST',
      body: {
        name: name.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 60),
        type: 'password',
        value: password,
      },
    });
    const secretId = res.data?.[0]?.secretId;
    if (typeof secretId !== 'number') {
      throw new ContaboApiError('CONTABO_SECRET_ERROR', 'Contabo Secrets API did not return a secretId.', 502, true);
    }
    return secretId;
  }

  async createInstance(params: {
    region: string;
    productId: string;
    imageId: string;
    displayName: string;
    hostname?: string;
    osFamily: 'LINUX' | 'WINDOWS';
    adminUsername?: string;
    rootPassword?: string;
  }): Promise<ContaboRemoteInstance> {
    let password: string;
    if (params.rootPassword) {
      const validationErr = validateVpsRootPassword(params.rootPassword);
      if (validationErr) {
        throw new ContaboApiError('INVALID_PASSWORD', validationErr, 400, false);
      }
      password = params.rootPassword;
    } else {
      password = generateStrongVpsPassword();
    }

    const chosenUsername = (params.adminUsername || 'admin').trim().toLowerCase();
    const userErr = validateVpsUsername(chosenUsername);
    if (userErr) {
      throw new ContaboApiError('INVALID_USERNAME', userErr, 400, false);
    }

    const secretId = await this.createPasswordSecret(`do-vps-${Date.now().toString(36)}`, password);
    // Contabo API strictly allows defaultUser: 'root' | 'admin' (Linux) or 'administrator' | 'admin' (Windows).
    // Any other customer-chosen username (besides 'root'/'admin' on Linux, or 'administrator'/'admin' on Windows) is provisioned via userData.
    const apiDefaultUser =
      params.osFamily === 'WINDOWS'
        ? chosenUsername === 'admin'
          ? 'admin'
          : 'administrator'
        : chosenUsername === 'admin'
          ? 'admin'
          : 'root';

    const userData =
      params.osFamily === 'LINUX'
        ? buildWhiteLabelLinuxUserData(params.hostname, chosenUsername, password)
        : chosenUsername !== 'administrator' && chosenUsername !== 'admin'
          ? buildWindowsCustomUserData(chosenUsername, password)
          : undefined;

    const res = await this.request<{ data?: Array<Record<string, any>> }>('/compute/instances', {
      method: 'POST',
      body: {
        imageId: params.imageId,
        productId: params.productId,
        region: mapRegionToContabo(params.region),
        period: 1,
        displayName: sanitizeContaboDisplayName(params.displayName),
        rootPassword: secretId,
        defaultUser: apiDefaultUser,
        ...(userData ? { userData } : {}),
      },
    });

    const first = res.data?.[0];
    if (!first?.instanceId) {
      throw new ContaboApiError('CONTABO_INVALID_RESPONSE', 'Contabo API did not return an instanceId.', 502, true);
    }
    return this.normalizeInstance({ ...first, defaultUser: chosenUsername }, password);
  }

  async getInstance(instanceId: string): Promise<ContaboRemoteInstance> {
    const res = await this.request<{ data?: Array<Record<string, any>> }>(
      `/compute/instances/${encodeURIComponent(instanceId)}`,
    );
    const first = res.data?.[0];
    if (!first?.instanceId) {
      throw new ContaboApiError('CONTABO_NOT_FOUND', 'Server instance was not found on Contabo.', 404, false);
    }
    return this.normalizeInstance(first);
  }

  async listInstances(): Promise<ContaboRemoteInstance[]> {
    const items: ContaboRemoteInstance[] = [];
    for (let page = 1; page <= 20; page++) {
      const res = await this.request<{
        data?: Array<Record<string, any>>;
        _pagination?: { totalPages?: number };
      }>(`/compute/instances?size=100&page=${page}`);
      for (const raw of Array.isArray(res.data) ? res.data : []) {
        if (raw?.instanceId) {
          items.push(this.normalizeInstance(raw));
        }
      }
      const totalPages = Number(res._pagination?.totalPages ?? 1);
      if (!Number.isFinite(totalPages) || page >= totalPages) break;
    }
    return items;
  }

  async startInstance(instanceId: string): Promise<void> {
    await this.request<void>(`/compute/instances/${encodeURIComponent(instanceId)}/actions/start`, { method: 'POST' });
  }

  async stopInstance(instanceId: string): Promise<void> {
    await this.request<void>(`/compute/instances/${encodeURIComponent(instanceId)}/actions/stop`, { method: 'POST' });
  }

  async restartInstance(instanceId: string): Promise<void> {
    await this.request<void>(`/compute/instances/${encodeURIComponent(instanceId)}/actions/restart`, { method: 'POST' });
  }

  async reinstallInstance(params: {
    instanceId: string;
    imageId: string;
    hostname?: string;
    osFamily: 'LINUX' | 'WINDOWS';
    adminUsername?: string;
    rootPassword?: string;
  }): Promise<ContaboRemoteInstance> {
    let password: string;
    if (params.rootPassword) {
      const validationErr = validateVpsRootPassword(params.rootPassword);
      if (validationErr) {
        throw new ContaboApiError('INVALID_PASSWORD', validationErr, 400, false);
      }
      password = params.rootPassword;
    } else {
      password = generateStrongVpsPassword();
    }

    const chosenUsername = (params.adminUsername || 'admin').trim().toLowerCase();
    const userErr = validateVpsUsername(chosenUsername);
    if (userErr) {
      throw new ContaboApiError('INVALID_USERNAME', userErr, 400, false);
    }

    const secretId = await this.createPasswordSecret(`do-reinstall-${Date.now().toString(36)}`, password);
    const apiDefaultUser =
      params.osFamily === 'WINDOWS'
        ? chosenUsername === 'admin'
          ? 'admin'
          : 'administrator'
        : chosenUsername === 'admin'
          ? 'admin'
          : 'root';

    const userData =
      params.osFamily === 'LINUX'
        ? buildWhiteLabelLinuxUserData(params.hostname, chosenUsername, password)
        : chosenUsername !== 'administrator' && chosenUsername !== 'admin'
          ? buildWindowsCustomUserData(chosenUsername, password)
          : undefined;

    const res = await this.request<{ data?: Array<Record<string, any>> }>(
      `/compute/instances/${encodeURIComponent(params.instanceId)}`,
      {
        method: 'PUT',
        body: {
          imageId: params.imageId,
          rootPassword: secretId,
          defaultUser: apiDefaultUser,
          ...(userData ? { userData } : {}),
        },
      },
    );
    const first = res.data?.[0];
    if (first?.instanceId) {
      return this.normalizeInstance({ ...first, defaultUser: chosenUsername }, password);
    }
    const fetched = await this.getInstance(params.instanceId);
    return { ...fetched, defaultUser: chosenUsername, generatedPassword: password };
  }

  async cancelInstance(instanceId: string): Promise<void> {
    try {
      await this.request<void>(`/compute/instances/${encodeURIComponent(instanceId)}/cancel`, { method: 'POST' });
    } catch (err) {
      if (err instanceof ContaboApiError && err.statusCode === 404) {
        // Fallback path in case endpoint version expects /actions/cancel; ignore 404 if already gone
        try {
          await this.request<void>(`/compute/instances/${encodeURIComponent(instanceId)}/actions/cancel`, { method: 'POST' });
        } catch (err2) {
          if (err2 instanceof ContaboApiError && err2.statusCode === 404) return;
          throw err2;
        }
        return;
      }
      throw err;
    }
  }
}
