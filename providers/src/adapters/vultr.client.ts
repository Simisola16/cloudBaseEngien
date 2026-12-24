/**
 * Production Vultr API v2 Client for automated Linux & Windows Cloud VPS hosting.
 * Never logs or exposes the Bearer API key in error messages.
 */

export class VultrApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode?: number,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'VultrApiError';
  }
}

export interface VultrCatalogOs {
  code: string;
  name: string;
  family: 'LINUX' | 'WINDOWS';
  description: string;
  /** Proven fallback Vultr OS ID if live /v2/os lookup is unavailable. */
  defaultVultrOsId: number;
  /** Case-insensitive matchers against Vultr's live /v2/os `name` field. */
  matchPatterns: RegExp[];
}

export interface VultrCatalogRegion {
  code: string;
  name: string;
  country: string;
  continent: string;
}

export const CURATED_VPS_OPERATING_SYSTEMS: VultrCatalogOs[] = [
  {
    code: 'ubuntu-24.04',
    name: 'Ubuntu 24.04 LTS x64',
    family: 'LINUX',
    description: 'Latest Ubuntu long-term support release — ideal for web apps, Docker, and production APIs.',
    defaultVultrOsId: 2284,
    matchPatterns: [/ubuntu\s*24\.04\s*lts/i, /ubuntu\s*24\.04/i],
  },
  {
    code: 'ubuntu-22.04',
    name: 'Ubuntu 22.04 LTS x64',
    family: 'LINUX',
    description: 'Battle-tested Ubuntu 22.04 LTS with broad software compatibility.',
    defaultVultrOsId: 1743,
    matchPatterns: [/ubuntu\s*22\.04\s*lts/i, /ubuntu\s*22\.04/i],
  },
  {
    code: 'debian-12',
    name: 'Debian 12 x64 (Bookworm)',
    family: 'LINUX',
    description: 'Lightweight, rock-solid Debian Linux with minimal overhead.',
    defaultVultrOsId: 2136,
    matchPatterns: [/debian\s*12\b/i],
  },
  {
    code: 'rocky-9',
    name: 'Rocky Linux 9 x64',
    family: 'LINUX',
    description: 'Enterprise-grade RHEL-compatible Linux server distribution.',
    defaultVultrOsId: 1869,
    matchPatterns: [/rocky\s*linux\s*9/i],
  },
  {
    code: 'alma-9',
    name: 'AlmaLinux 9 x64',
    family: 'LINUX',
    description: 'Binary-compatible RHEL 9 downstream server operating system.',
    defaultVultrOsId: 1868,
    matchPatterns: [/almalinux\s*9/i],
  },
  {
    code: 'windows-2022',
    name: 'Windows Server 2022 Standard x64',
    family: 'WINDOWS',
    description: 'Licensed Windows Server 2022 with full Administrator Remote Desktop (RDP) access.',
    defaultVultrOsId: 477,
    matchPatterns: [/windows\s*(server\s*)?2022\s*standard/i, /windows\s*2022\s*x64/i],
  },
  {
    code: 'windows-2025',
    name: 'Windows Server 2025 Standard x64',
    family: 'WINDOWS',
    description: 'Latest licensed Windows Server 2025 with Administrator Remote Desktop (RDP) access.',
    defaultVultrOsId: 2457,
    matchPatterns: [/windows\s*(server\s*)?2025\s*standard/i, /windows\s*2025\s*x64/i],
  },
];

export const CURATED_VPS_REGIONS: VultrCatalogRegion[] = [
  { code: 'ewr', name: 'New York / New Jersey', country: 'US', continent: 'North America' },
  { code: 'dfw', name: 'Dallas, TX', country: 'US', continent: 'North America' },
  { code: 'mia', name: 'Miami, FL', country: 'US', continent: 'North America' },
  { code: 'ord', name: 'Chicago, IL', country: 'US', continent: 'North America' },
  { code: 'lax', name: 'Los Angeles, CA', country: 'US', continent: 'North America' },
  { code: 'sea', name: 'Seattle, WA', country: 'US', continent: 'North America' },
  { code: 'lhr', name: 'London', country: 'GB', continent: 'Europe' },
  { code: 'fra', name: 'Frankfurt', country: 'DE', continent: 'Europe' },
  { code: 'ams', name: 'Amsterdam', country: 'NL', continent: 'Europe' },
  { code: 'sgp', name: 'Singapore', country: 'SG', continent: 'Asia-Pacific' },
  { code: 'nrt', name: 'Tokyo', country: 'JP', continent: 'Asia-Pacific' },
  { code: 'syd', name: 'Sydney', country: 'AU', continent: 'Asia-Pacific' },
];

export interface VultrAccountSummary {
  accountName: string | null;
  email: string | null;
  balanceCents: number;
  pendingChargesCents: number;
}

export interface VultrRemoteOs {
  id: number;
  name: string;
  arch: string;
  family: string;
}

export interface VultrRemoteInstance {
  id: string;
  os: string;
  ram: number;
  disk: number;
  mainIp: string | null;
  vcpuCount: number;
  region: string;
  plan: string;
  status: string; // 'pending' | 'active' | 'suspended' | 'resizing'
  powerStatus: string; // 'running' | 'stopped'
  serverStatus: string; // 'none' | 'locked' | 'installingbooting' | 'ok'
  label: string;
  hostname: string;
  defaultPassword: string | null;
  osId: number | null;
}

export interface VultrClientOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class VultrClient {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private cachedOsList: { fetchedAt: number; items: VultrRemoteOs[] } | null = null;

  constructor(options: VultrClientOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    this.baseUrl = (options.baseUrl ?? 'https://api.vultr.com/v2').replace(/\/$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 25_000;
  }

  get isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  private assertConfigured(): string {
    if (!this.apiKey) {
      throw new VultrApiError(
        'VPS_PROVIDER_UNCONFIGURED',
        'VPS infrastructure API key (VULTR_API_KEY) is not configured on this server yet.',
        503,
        false,
      );
    }
    return this.apiKey;
  }

  private async request<T>(
    path: string,
    init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown } = {},
  ): Promise<T> {
    const key = this.assertConfigured();
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(url, {
        method: init.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });

      if (res.status === 204) {
        return undefined as unknown as T;
      }

      const rawText = await res.text();
      let json: Record<string, any> = {};
      if (rawText) {
        try {
          json = JSON.parse(rawText) as Record<string, any>;
        } catch {
          json = { error: rawText.slice(0, 300) };
        }
      }

      if (!res.ok) {
        const msg =
          (typeof json.error === 'string' && json.error) ||
          (typeof json.message === 'string' && json.message) ||
          `Infrastructure provider returned HTTP ${res.status}`;
        const retryable = res.status === 429 || res.status >= 500;
        const code =
          res.status === 401 || res.status === 403
            ? 'VULTR_AUTH_FAILED'
            : res.status === 404
              ? 'VULTR_NOT_FOUND'
              : res.status === 429
                ? 'VULTR_RATE_LIMITED'
                : 'VULTR_API_ERROR';
        throw new VultrApiError(code, msg, res.status, retryable);
      }

      return json as T;
    } catch (err) {
      if (err instanceof VultrApiError) throw err;
      const isAbort = (err as Error)?.name === 'AbortError';
      throw new VultrApiError(
        isAbort ? 'VULTR_TIMEOUT' : 'VULTR_NETWORK_ERROR',
        isAbort ? 'Infrastructure API request timed out.' : (err as Error).message || 'Infrastructure API request failed.',
        502,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private normalizeInstance(raw: Record<string, any>): VultrRemoteInstance {
    const ip = typeof raw.main_ip === 'string' && raw.main_ip !== '0.0.0.0' && raw.main_ip.trim() ? raw.main_ip.trim() : null;
    return {
      id: String(raw.id ?? ''),
      os: String(raw.os ?? ''),
      ram: Number(raw.ram ?? 0),
      disk: Number(raw.disk ?? 0),
      mainIp: ip,
      vcpuCount: Number(raw.vcpu_count ?? 0),
      region: String(raw.region ?? ''),
      plan: String(raw.plan ?? ''),
      status: String(raw.status ?? 'pending').toLowerCase(),
      powerStatus: String(raw.power_status ?? 'stopped').toLowerCase(),
      serverStatus: String(raw.server_status ?? 'none').toLowerCase(),
      label: String(raw.label ?? ''),
      hostname: String(raw.hostname ?? ''),
      defaultPassword: typeof raw.default_password === 'string' && raw.default_password ? raw.default_password : null,
      osId: typeof raw.os_id === 'number' ? raw.os_id : null,
    };
  }

  async getAccount(): Promise<VultrAccountSummary> {
    const res = await this.request<{ account?: Record<string, any> }>('/account');
    const a = res.account ?? {};
    const balanceDollars = Number(a.balance ?? 0);
    const pendingDollars = Number(a.pending_charges ?? 0);
    return {
      accountName: typeof a.name === 'string' ? a.name : null,
      email: typeof a.email === 'string' ? a.email : null,
      balanceCents: Number.isFinite(balanceDollars) ? Math.round(balanceDollars * 100) : 0,
      pendingChargesCents: Number.isFinite(pendingDollars) ? Math.round(pendingDollars * 100) : 0,
    };
  }

  async listOs(): Promise<VultrRemoteOs[]> {
    const now = Date.now();
    if (this.cachedOsList && now - this.cachedOsList.fetchedAt < 60 * 60 * 1000) {
      return this.cachedOsList.items;
    }
    const res = await this.request<{ os?: Array<Record<string, any>> }>('/os?per_page=200');
    const items: VultrRemoteOs[] = (Array.isArray(res.os) ? res.os : []).map((o) => ({
      id: Number(o.id),
      name: String(o.name ?? ''),
      arch: String(o.arch ?? ''),
      family: String(o.family ?? ''),
    }));
    this.cachedOsList = { fetchedAt: now, items };
    return items;
  }

  /**
   * Resolves a curated OS code (e.g. `ubuntu-24.04` or `windows-2022`) to the live Vultr `os_id`.
   * Checks live `GET /v2/os` first (cached 1h), falling back safely to the verified default ID.
   */
  async resolveOsId(osCode: string): Promise<{ os: VultrCatalogOs; vultrOsId: number }> {
    const os = CURATED_VPS_OPERATING_SYSTEMS.find((o) => o.code === osCode);
    if (!os) {
      throw new VultrApiError('INVALID_OS', `Unsupported operating system "${osCode}".`, 400, false);
    }
    if (this.isConfigured) {
      try {
        const live = await this.listOs();
        for (const pattern of os.matchPatterns) {
          const hit = live.find((item) => item.arch === 'x64' && pattern.test(item.name));
          if (hit && Number.isFinite(hit.id)) {
            return { os, vultrOsId: hit.id };
          }
        }
        for (const pattern of os.matchPatterns) {
          const hit = live.find((item) => pattern.test(item.name));
          if (hit && Number.isFinite(hit.id)) {
            return { os, vultrOsId: hit.id };
          }
        }
      } catch {
        // Fallback to verified static OS ID if /v2/os temporarily fails
      }
    }
    return { os, vultrOsId: os.defaultVultrOsId };
  }

  async createInstance(params: {
    region: string;
    plan: string;
    osId: number;
    label: string;
    hostname: string;
  }): Promise<VultrRemoteInstance> {
    const res = await this.request<{ instance?: Record<string, any> }>('/instances', {
      method: 'POST',
      body: {
        region: params.region,
        plan: params.plan,
        os_id: params.osId,
        label: params.label.slice(0, 64),
        hostname: params.hostname.slice(0, 63),
        enable_ipv6: false,
        backups: 'disabled',
      },
    });
    if (!res.instance?.id) {
      throw new VultrApiError('VULTR_INVALID_RESPONSE', 'Infrastructure API did not return a server instance ID.', 502, true);
    }
    return this.normalizeInstance(res.instance);
  }

  async getInstance(instanceId: string): Promise<VultrRemoteInstance> {
    const res = await this.request<{ instance?: Record<string, any> }>(
      `/instances/${encodeURIComponent(instanceId)}`,
    );
    if (!res.instance?.id) {
      throw new VultrApiError('VULTR_NOT_FOUND', 'Server instance was not found on infrastructure provider.', 404, false);
    }
    return this.normalizeInstance(res.instance);
  }

  async startInstance(instanceId: string): Promise<void> {
    await this.request<void>(`/instances/${encodeURIComponent(instanceId)}/start`, { method: 'POST' });
  }

  async haltInstance(instanceId: string): Promise<void> {
    await this.request<void>(`/instances/${encodeURIComponent(instanceId)}/halt`, { method: 'POST' });
  }

  async rebootInstance(instanceId: string): Promise<void> {
    await this.request<void>(`/instances/${encodeURIComponent(instanceId)}/reboot`, { method: 'POST' });
  }

  async reinstallInstance(instanceId: string, hostname?: string): Promise<VultrRemoteInstance> {
    const res = await this.request<{ instance?: Record<string, any> }>(
      `/instances/${encodeURIComponent(instanceId)}/reinstall`,
      {
        method: 'POST',
        body: hostname ? { hostname: hostname.slice(0, 63) } : {},
      },
    );
    if (res?.instance?.id) {
      return this.normalizeInstance(res.instance);
    }
    return this.getInstance(instanceId);
  }

  async deleteInstance(instanceId: string): Promise<void> {
    try {
      await this.request<void>(`/instances/${encodeURIComponent(instanceId)}`, { method: 'DELETE' });
    } catch (err) {
      if (err instanceof VultrApiError && err.statusCode === 404) {
        return; // Already deleted upstream (idempotent)
      }
      throw err;
    }
  }
}
