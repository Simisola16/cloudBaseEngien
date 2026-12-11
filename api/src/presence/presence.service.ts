import { EventEmitter } from 'events';
import { Injectable } from '@nestjs/common';
import { sanitizePlainText } from '@cloudbase/security';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { extractClientIp, isPrivateOrLoopbackIp } from '../common/client-ip';

export type PresenceStatus = 'ONLINE' | 'IDLE' | 'OFFLINE';

export interface HeartbeatInput {
  path?: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number;
  source?: 'BROWSER_GPS' | 'TIMEZONE_FALLBACK';
}

export interface RequestLocationContext {
  ip?: string;
  userAgent?: string;
  headers: Record<string, string | string[] | undefined>;
}

interface GeoResult {
  country: string | null;
  countryCode: string | null;
  region: string | null;
  city: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  locationSource: string;
  accuracyMeters: number | null;
}

export interface LiveClientLocation {
  userId: string;
  email: string;
  name: string;
  role: string;
  accountStatus: string;
  presenceStatus: PresenceStatus;
  activeSessionsCount: number;
  sessionId: string | null;
  ipAddress: string | null;
  country: string | null;
  countryCode: string | null;
  region: string | null;
  city: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  locationSource: string | null;
  accuracyMeters: number | null;
  currentPath: string | null;
  userAgent: string | null;
  lastHeartbeatAt: string | null;
  lastSeenAt: string | null;
}

export interface LiveLocationsSnapshot {
  generatedAt: string;
  summary: {
    totalClients: number;
    online: number;
    idle: number;
    offline: number;
    countries: number;
  };
  clients: LiveClientLocation[];
}

const ONLINE_WINDOW_MS = 45_000;
const IDLE_WINDOW_MS = 5 * 60_000;
const GEO_CACHE_TTL_MS = 15 * 60_000;

function firstHeader(headers: Record<string, string | string[] | undefined>, key: string): string | undefined {
  const val = headers[key.toLowerCase()];
  if (Array.isArray(val)) return val[0]?.trim();
  return typeof val === 'string' ? val.trim() : undefined;
}

function normalizeIp(rawIp: string | undefined, headers: Record<string, string | string[] | undefined>): string | null {
  return extractClientIp(rawIp, headers);
}

function parseFiniteNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function toTimestampMs(d: Date | string | null | undefined): number {
  if (!d) return 0;
  return d instanceof Date ? d.getTime() : new Date(d).getTime();
}

export function computePresenceStatus(
  lastHeartbeatAt: Date | string | null | undefined,
  revokedAt: Date | string | null | undefined,
  nowMs = Date.now(),
): PresenceStatus {
  if (revokedAt || !lastHeartbeatAt) return 'OFFLINE';
  const ageMs = nowMs - toTimestampMs(lastHeartbeatAt);
  if (ageMs <= ONLINE_WINDOW_MS) return 'ONLINE';
  if (ageMs <= IDLE_WINDOW_MS) return 'IDLE';
  return 'OFFLINE';
}

@Injectable()
export class PresenceService {
  private readonly events = new EventEmitter();
  private readonly ipGeoCache = new Map<string, { expiresAt: number; data: Partial<GeoResult> }>();
  private readonly reverseGeoCache = new Map<string, { expiresAt: number; data: Partial<GeoResult> }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
  ) {
    this.events.setMaxListeners(200);
  }

  onUpdate(listener: () => void): () => void {
    this.events.on('presence:changed', listener);
    return () => {
      this.events.off('presence:changed', listener);
    };
  }

  private emitChanged() {
    this.events.emit('presence:changed');
  }

  private async reverseGeocode(lat: number, lon: number): Promise<Partial<GeoResult>> {
    if (this.appConfig.config.isTest) return {};
    const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    const cached = this.reverseGeoCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&zoom=10`,
        {
          headers: { 'User-Agent': 'Cloudbase-ControlPlane/1.0 (presence-telemetry)', Accept: 'application/json' },
          signal: controller.signal,
        },
      );
      clearTimeout(timeout);
      if (!res.ok) return {};
      const json = (await res.json()) as { address?: Record<string, string> };
      const addr = json.address ?? {};
      const data: Partial<GeoResult> = {
        city: addr.city || addr.town || addr.village || addr.municipality || addr.county || null,
        region: addr.state || addr.region || addr.province || null,
        country: addr.country || null,
        countryCode: addr.country_code ? addr.country_code.toUpperCase() : null,
      };
      this.reverseGeoCache.set(key, { expiresAt: Date.now() + GEO_CACHE_TTL_MS * 2, data });
      return data;
    } catch {
      return {};
    }
  }

  private async lookupIpGeo(ip: string | null): Promise<Partial<GeoResult> | null> {
    if (this.appConfig.config.isTest) return null;
    const isPrivate = isPrivateOrLoopbackIp(ip);
    const cacheKey = isPrivate ? '__egress__' : (ip as string);
    const cached = this.ipGeoCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2500);
      const endpoint = isPrivate ? 'https://ipwho.is/' : `https://ipwho.is/${encodeURIComponent(ip as string)}`;
      const res = await fetch(endpoint, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const json = (await res.json()) as {
          success?: boolean;
          country?: string;
          country_code?: string;
          region?: string;
          city?: string;
          latitude?: number;
          longitude?: number;
          timezone?: { id?: string };
        };
        if (json.success !== false && (json.country || json.city || typeof json.latitude === 'number')) {
          const data: Partial<GeoResult> = {
            country: json.country ?? null,
            countryCode: json.country_code ? json.country_code.toUpperCase() : null,
            region: json.region ?? null,
            city: json.city ?? null,
            latitude: typeof json.latitude === 'number' ? json.latitude : null,
            longitude: typeof json.longitude === 'number' ? json.longitude : null,
            timezone: json.timezone?.id ?? null,
          };
          this.ipGeoCache.set(cacheKey, { expiresAt: Date.now() + GEO_CACHE_TTL_MS, data });
          return data;
        }
      }
    } catch {
      // Fall through to secondary geo provider
    }

    // Secondary free IP geolocation fallback (get.geojs.io) when ipwho.is is throttled or unreachable
    if (!isPrivate && ip) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2500);
        const res = await fetch(`https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (res.ok) {
          const json = (await res.json()) as {
            country?: string;
            country_code?: string;
            region?: string;
            city?: string;
            latitude?: string | number;
            longitude?: string | number;
            timezone?: string;
          };
          const lat = parseFiniteNumber(json.latitude, -90, 90);
          const lon = parseFiniteNumber(json.longitude, -180, 180);
          if (json.country || json.city || lat !== null) {
            const data: Partial<GeoResult> = {
              country: json.country ?? null,
              countryCode: json.country_code ? json.country_code.toUpperCase() : null,
              region: json.region ?? null,
              city: json.city ?? null,
              latitude: lat,
              longitude: lon,
              timezone: json.timezone ?? null,
            };
            this.ipGeoCache.set(cacheKey, { expiresAt: Date.now() + GEO_CACHE_TTL_MS, data });
            return data;
          }
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  private extractEdgeHeaderGeo(headers: Record<string, string | string[] | undefined>): Partial<GeoResult> | null {
    const countryCode = firstHeader(headers, 'cf-ipcountry') || firstHeader(headers, 'x-vercel-ip-country');
    const cityRaw = firstHeader(headers, 'cf-ipcity') || firstHeader(headers, 'x-vercel-ip-city');
    const region = firstHeader(headers, 'cf-region') || firstHeader(headers, 'x-vercel-ip-country-region');
    const lat = parseFiniteNumber(firstHeader(headers, 'cf-iplatitude') || firstHeader(headers, 'x-vercel-ip-latitude'), -90, 90);
    const lon = parseFiniteNumber(firstHeader(headers, 'cf-iplongitude') || firstHeader(headers, 'x-vercel-ip-longitude'), -180, 180);

    if (!countryCode && !cityRaw && lat === null) return null;
    let city: string | null = cityRaw ?? null;
    if (city) {
      try {
        city = decodeURIComponent(city);
      } catch {
        // Keep raw city string
      }
    }
    return {
      countryCode: countryCode ? countryCode.toUpperCase() : null,
      country: countryCode ? countryCode.toUpperCase() : null,
      region: region ?? null,
      city,
      latitude: lat,
      longitude: lon,
    };
  }

  async recordHeartbeat(
    userId: string,
    sessionId: string | undefined,
    input: HeartbeatInput,
    ctx: RequestLocationContext,
  ) {
    const now = new Date();
    const ipAddress = normalizeIp(ctx.ip, ctx.headers);
    const currentPath = input.path ? sanitizePlainText(input.path, 200) : undefined;
    const browserTimezone = input.timezone ? sanitizePlainText(input.timezone, 80) : null;
    const lat = parseFiniteNumber(input.latitude, -90, 90);
    const lon = parseFiniteNumber(input.longitude, -180, 180);
    const accuracyMeters = parseFiniteNumber(input.accuracyMeters, 0, 500_000);

    let geo: GeoResult | null = null;

    // 1. Exact browser geolocation (highest precision when granted by client)
    if (lat !== null && lon !== null) {
      const rev = await this.reverseGeocode(lat, lon);
      geo = {
        country: rev.country ?? null,
        countryCode: rev.countryCode ?? null,
        region: rev.region ?? null,
        city: rev.city ?? null,
        latitude: Number(lat.toFixed(5)),
        longitude: Number(lon.toFixed(5)),
        timezone: browserTimezone,
        locationSource: 'BROWSER_GPS',
        accuracyMeters: accuracyMeters !== null ? Math.round(accuracyMeters) : null,
      };
    } else {
      // 2. CDN / Edge proxy geo headers (Cloudflare / Vercel), enriched with IP geo if city/coordinates are absent
      const edge = this.extractEdgeHeaderGeo(ctx.headers);
      const needsIpEnrichment = !edge || edge.latitude === null || edge.longitude === null || !edge.city;
      const ipGeo = needsIpEnrichment ? await this.lookupIpGeo(ipAddress) : null;

      if (edge && edge.city && edge.latitude !== null && edge.longitude !== null) {
        geo = {
          country: edge.country ?? null,
          countryCode: edge.countryCode ?? null,
          region: edge.region ?? null,
          city: edge.city ?? null,
          latitude: edge.latitude ?? null,
          longitude: edge.longitude ?? null,
          timezone: browserTimezone,
          locationSource: 'EDGE_HEADER',
          accuracyMeters: null,
        };
      } else if (ipGeo && (ipGeo.city || ipGeo.country || ipGeo.latitude !== null)) {
        geo = {
          country: ipGeo.country ?? edge?.country ?? null,
          countryCode: ipGeo.countryCode ?? edge?.countryCode ?? null,
          region: ipGeo.region ?? edge?.region ?? null,
          city: ipGeo.city ?? edge?.city ?? null,
          latitude: ipGeo.latitude ?? edge?.latitude ?? null,
          longitude: ipGeo.longitude ?? edge?.longitude ?? null,
          timezone: browserTimezone ?? ipGeo.timezone ?? null,
          locationSource: 'IP_GEO',
          accuracyMeters: null,
        };
      } else if (edge) {
        geo = {
          country: edge.country ?? null,
          countryCode: edge.countryCode ?? null,
          region: edge.region ?? null,
          city: edge.city ?? null,
          latitude: edge.latitude ?? null,
          longitude: edge.longitude ?? null,
          timezone: browserTimezone,
          locationSource: 'EDGE_HEADER',
          accuracyMeters: null,
        };
      } else {
        geo = {
          country: null,
          countryCode: null,
          region: null,
          city: null,
          latitude: null,
          longitude: null,
          timezone: browserTimezone,
          locationSource: isPrivateOrLoopbackIp(ipAddress) ? 'LOCAL_NETWORK' : 'UNRESOLVED',
          accuracyMeters: null,
        };
      }
    }

    if (sessionId) {
      const existing = await this.prisma.session.findUnique({ where: { id: sessionId } });
      if (existing && existing.userId === userId) {
        // Keep previously captured BROWSER_GPS coordinates if the current heartbeat only sent path/ping
        const preserveGps = existing.locationSource === 'BROWSER_GPS' && geo.locationSource !== 'BROWSER_GPS';
        const data: Record<string, unknown> = {
          lastHeartbeatAt: now,
          lastUsedAt: now,
          ...(ipAddress ? { ipAddress } : {}),
          ...(ctx.userAgent ? { userAgent: ctx.userAgent.slice(0, 300) } : {}),
          ...(currentPath !== undefined ? { currentPath } : {}),
        };
        if (!preserveGps) {
          data.country = geo.country ?? existing.country ?? null;
          data.countryCode = geo.countryCode ?? existing.countryCode ?? null;
          data.region = geo.region ?? existing.region ?? null;
          data.city = geo.city ?? existing.city ?? null;
          data.latitude = geo.latitude ?? existing.latitude ?? null;
          data.longitude = geo.longitude ?? existing.longitude ?? null;
          data.timezone = geo.timezone ?? existing.timezone ?? null;
          data.locationSource = geo.locationSource;
          data.accuracyMeters = geo.accuracyMeters;
        } else if (browserTimezone && !existing.timezone) {
          data.timezone = browserTimezone;
        }

        await this.prisma.session.update({
          where: { id: sessionId },
          data: data as never,
        });
      }
    }

    this.emitChanged();

    return {
      ok: true,
      recordedAt: now.toISOString(),
      presenceStatus: 'ONLINE' as PresenceStatus,
      location: {
        city: geo.city,
        region: geo.region,
        country: geo.country,
        countryCode: geo.countryCode,
        latitude: geo.latitude,
        longitude: geo.longitude,
        timezone: geo.timezone,
        locationSource: geo.locationSource,
      },
    };
  }

  async getLiveLocationsSnapshot(): Promise<LiveLocationsSnapshot> {
    const nowMs = Date.now();
    const [users, sessions] = await Promise.all([
      this.prisma.user.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          status: true,
          lastLoginAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.session.findMany({
        orderBy: { lastUsedAt: 'desc' },
        take: 500,
      }),
    ]);

    const sessionsByUser = new Map<string, typeof sessions>();
    for (const s of sessions) {
      const list = sessionsByUser.get(s.userId) ?? [];
      list.push(s);
      sessionsByUser.set(s.userId, list);
    }

    const clients: LiveClientLocation[] = users.map((u) => {
      const userSessions = sessionsByUser.get(u.id) ?? [];
      const activeSessions = userSessions.filter((s) => !s.revokedAt && s.expiresAt > new Date(nowMs));

      // Prefer the session with the most recent heartbeat, falling back to lastUsedAt / createdAt
      const sorted = [...userSessions].sort((a, b) => {
        const aTime = toTimestampMs(a.lastHeartbeatAt ?? a.lastUsedAt ?? a.createdAt);
        const bTime = toTimestampMs(b.lastHeartbeatAt ?? b.lastUsedAt ?? b.createdAt);
        return bTime - aTime;
      });
      const latest = sorted[0] ?? null;

      const status = latest ? computePresenceStatus(latest.lastHeartbeatAt, latest.revokedAt, nowMs) : 'OFFLINE';
      const latestSeenDate = latest ? (latest.lastHeartbeatAt ?? latest.lastUsedAt ?? latest.createdAt) : u.lastLoginAt;

      return {
        userId: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        accountStatus: u.status,
        presenceStatus: status,
        activeSessionsCount: activeSessions.length,
        sessionId: latest?.id ?? null,
        ipAddress: latest?.ipAddress ?? null,
        country: latest?.country ?? null,
        countryCode: latest?.countryCode ?? null,
        region: latest?.region ?? null,
        city: latest?.city ?? null,
        latitude: latest?.latitude ?? null,
        longitude: latest?.longitude ?? null,
        timezone: latest?.timezone ?? null,
        locationSource: latest?.locationSource ?? null,
        accuracyMeters: latest?.accuracyMeters ?? null,
        currentPath: latest?.currentPath ?? null,
        userAgent: latest?.userAgent ?? null,
        lastHeartbeatAt: latest?.lastHeartbeatAt ? new Date(latest.lastHeartbeatAt).toISOString() : null,
        lastSeenAt: latestSeenDate ? new Date(latestSeenDate).toISOString() : null,
      };
    });

    const rank: Record<PresenceStatus, number> = { ONLINE: 0, IDLE: 1, OFFLINE: 2 };
    clients.sort((a, b) => {
      if (rank[a.presenceStatus] !== rank[b.presenceStatus]) return rank[a.presenceStatus] - rank[b.presenceStatus];
      const aTime = a.lastSeenAt ? new Date(a.lastSeenAt).getTime() : 0;
      const bTime = b.lastSeenAt ? new Date(b.lastSeenAt).getTime() : 0;
      return bTime - aTime;
    });

    const countries = new Set(clients.map((c) => c.countryCode || c.country).filter(Boolean));
    return {
      generatedAt: new Date(nowMs).toISOString(),
      summary: {
        totalClients: clients.length,
        online: clients.filter((c) => c.presenceStatus === 'ONLINE').length,
        idle: clients.filter((c) => c.presenceStatus === 'IDLE').length,
        offline: clients.filter((c) => c.presenceStatus === 'OFFLINE').length,
        countries: countries.size,
      },
      clients,
    };
  }
}
