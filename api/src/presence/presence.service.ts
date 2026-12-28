import { EventEmitter } from 'events';
import { Injectable } from '@nestjs/common';
import { sanitizePlainText } from '@cloudbase/security';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { extractClientIp, isPrivateOrLoopbackIp } from '../common/client-ip';

export type PresenceStatus = 'ONLINE' | 'IDLE' | 'OFFLINE';

export interface EdgeGeoPayload {
  country?: string | null;
  countryCode?: string | null;
  region?: string | null;
  city?: string | null;
  postalCode?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}

export interface HeartbeatInput {
  path?: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number;
  source?: 'BROWSER_GPS' | 'TIMEZONE_FALLBACK';
  edgeGeo?: EdgeGeoPayload;
}

export interface VisitorHeartbeatInput extends HeartbeatInput {
  visitorId?: string;
  referrer?: string;
  screenSize?: string;
  language?: string;
  isNavigation?: boolean;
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
  district: string | null;
  postalCode: string | null;
  isp: string | null;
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
  district: string | null;
  postalCode: string | null;
  isp: string | null;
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

export interface LiveWebsiteVisitor {
  id: string;
  visitorId: string;
  presenceStatus: PresenceStatus;
  ipAddress: string | null;
  country: string | null;
  countryCode: string | null;
  region: string | null;
  city: string | null;
  district: string | null;
  postalCode: string | null;
  isp: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  locationSource: string | null;
  accuracyMeters: number | null;
  currentPath: string | null;
  landingPath: string | null;
  referrer: string | null;
  pageViews: number;
  userAgent: string | null;
  screenSize: string | null;
  language: string | null;
  firstSeenAt: string;
  lastHeartbeatAt: string;
}

export interface LiveLocationsSnapshot {
  generatedAt: string;
  summary: {
    totalClients: number;
    online: number;
    idle: number;
    offline: number;
    countries: number;
    totalVisitors: number;
    visitorsOnline: number;
    visitorsIdle: number;
    visitorsToday: number;
    gpsPinned: number;
  };
  clients: LiveClientLocation[];
  visitors: LiveWebsiteVisitor[];
}

const ONLINE_WINDOW_MS = 45_000;
const IDLE_WINDOW_MS = 5 * 60_000;
const GEO_CACHE_TTL_MS = 15 * 60_000;
const VISITOR_RETENTION_DAYS = 7;

const BOT_UA_RE =
  /bot|crawl|spider|slurp|mediapartners|headlesschrome|lighthouse|vercel|pingdom|uptime|statuscake|curl|wget|python-requests|go-http-client|axios|node-fetch|ahrefs|semrush|mj12bot|bytespider|petalbot|facebookexternalhit|twitterbot|whatsapp|telegrambot/i;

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

function countryCodeToName(code: string | null | undefined): string | null {
  if (!code || !/^[A-Za-z]{2}$/.test(code.trim())) return null;
  try {
    const display = new Intl.DisplayNames(['en'], { type: 'region' });
    return display.of(code.trim().toUpperCase()) ?? code.trim().toUpperCase();
  } catch {
    return code.trim().toUpperCase();
  }
}

function cleanReferrer(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    // Skip internal same-site navigation referrers
    if (/(^|\.)databaseorbit\.com$/i.test(u.hostname) || u.hostname === 'localhost') return null;
    return `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`.slice(0, 220);
  } catch {
    return sanitizePlainText(trimmed, 220) || null;
  }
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

  /**
   * High-precision reverse geocoding (street/neighborhood/suburb + city + state + postcode + country)
   * using OpenStreetMap Nominatim zoom=18 with BigDataCloud fallback.
   */
  private async reverseGeocode(lat: number, lon: number): Promise<Partial<GeoResult>> {
    if (this.appConfig.config.isTest) return {};
    // 4 decimals ~= 11 meters — keeps neighborhood/street precision intact while still caching repeated pings
    const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
    const cached = this.reverseGeoCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    let data: Partial<GeoResult> = {};

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&zoom=18&addressdetails=1`,
        {
          headers: {
            'User-Agent': 'DatabaseOrbit-ControlPlane/1.0 (https://databaseorbit.com)',
            Accept: 'application/json',
            'Accept-Language': 'en',
          },
          signal: controller.signal,
        },
      );
      clearTimeout(timeout);
      if (res.ok) {
        const json = (await res.json()) as { address?: Record<string, string> };
        const addr = json.address ?? {};
        const streetPart = [addr.house_number, addr.road].filter(Boolean).join(' ').trim();
        const localityPart =
          addr.neighbourhood || addr.suburb || addr.quarter || addr.city_district || addr.residential || '';
        const district =
          [streetPart, localityPart]
            .filter((p) => Boolean(p))
            .filter((p, idx, arr) => arr.indexOf(p) === idx)
            .join(', ')
            .slice(0, 140) || null;
        const city =
          addr.city || addr.town || addr.village || addr.municipality || addr.county || addr.state_district || null;
        const region = addr.state || addr.region || addr.province || null;
        const countryCode = addr.country_code ? addr.country_code.toUpperCase() : null;
        const country = addr.country || countryCodeToName(countryCode);

        data = {
          district: district && district.toLowerCase() !== (city ?? '').toLowerCase() ? district : null,
          city,
          region,
          postalCode: addr.postcode ?? null,
          country,
          countryCode,
        };
      }
    } catch {
      // Fall through to BigDataCloud
    }

    // Secondary ultra-fast reverse geocoder when Nominatim is unavailable or misses locality
    if (!data.city && !data.country) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2500);
        const res = await fetch(
          `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&localityLanguage=en`,
          { headers: { Accept: 'application/json' }, signal: controller.signal },
        );
        clearTimeout(timeout);
        if (res.ok) {
          const json = (await res.json()) as {
            locality?: string;
            city?: string;
            principalSubdivision?: string;
            countryName?: string;
            countryCode?: string;
            postcode?: string;
          };
          const city = json.city || json.locality || null;
          const district =
            json.locality && city && json.locality.toLowerCase() !== city.toLowerCase() ? json.locality : null;
          data = {
            district,
            city,
            region: json.principalSubdivision || null,
            postalCode: json.postcode || null,
            country: json.countryName || countryCodeToName(json.countryCode),
            countryCode: json.countryCode ? json.countryCode.toUpperCase() : null,
          };
        }
      } catch {
        // Ignore
      }
    }

    if (data.city || data.country || data.district) {
      this.reverseGeoCache.set(key, { expiresAt: Date.now() + GEO_CACHE_TTL_MS * 2, data });
    }
    return data;
  }

  private async lookupIpGeo(ip: string | null): Promise<Partial<GeoResult> | null> {
    if (this.appConfig.config.isTest) return null;
    const isPrivate = isPrivateOrLoopbackIp(ip);
    const cacheKey = isPrivate ? '__egress__' : (ip as string);
    const cached = this.ipGeoCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    // 1. ipwho.is (returns city, region, postal, ISP/org, accurate coordinates)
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
          postal?: string;
          latitude?: number;
          longitude?: number;
          timezone?: { id?: string };
          connection?: { isp?: string; org?: string };
        };
        if (json.success !== false && (json.country || json.city || typeof json.latitude === 'number')) {
          const data: Partial<GeoResult> = {
            country: json.country ?? null,
            countryCode: json.country_code ? json.country_code.toUpperCase() : null,
            region: json.region ?? null,
            city: json.city ?? null,
            postalCode: json.postal ?? null,
            isp: json.connection?.isp || json.connection?.org || null,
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

    // 2. ipapi.co fallback (high accuracy MaxMind-backed city/postal/org)
    if (!isPrivate && ip) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2500);
        const res = await fetch(`https://ipapi.co/${encodeURIComponent(ip)}/json/`, {
          headers: { Accept: 'application/json', 'User-Agent': 'DatabaseOrbit/1.0' },
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (res.ok) {
          const json = (await res.json()) as {
            error?: boolean;
            country_name?: string;
            country_code?: string;
            region?: string;
            city?: string;
            postal?: string;
            org?: string;
            latitude?: number;
            longitude?: number;
            timezone?: string;
          };
          if (!json.error && (json.country_name || json.city || typeof json.latitude === 'number')) {
            const data: Partial<GeoResult> = {
              country: json.country_name ?? countryCodeToName(json.country_code),
              countryCode: json.country_code ? json.country_code.toUpperCase() : null,
              region: json.region ?? null,
              city: json.city ?? null,
              postalCode: json.postal ?? null,
              isp: json.org ?? null,
              latitude: typeof json.latitude === 'number' ? json.latitude : null,
              longitude: typeof json.longitude === 'number' ? json.longitude : null,
              timezone: json.timezone ?? null,
            };
            this.ipGeoCache.set(cacheKey, { expiresAt: Date.now() + GEO_CACHE_TTL_MS, data });
            return data;
          }
        }
      } catch {
        // Fall through to tertiary
      }
    }

    // 3. Tertiary fallback (get.geojs.io)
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
            organization_name?: string;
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
              isp: json.organization_name ?? null,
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

  private extractEdgeHeaderGeo(
    headers: Record<string, string | string[] | undefined>,
    clientEdge?: EdgeGeoPayload,
  ): Partial<GeoResult> | null {
    const hdrCountryCode = firstHeader(headers, 'cf-ipcountry') || firstHeader(headers, 'x-vercel-ip-country');
    const hdrCityRaw = firstHeader(headers, 'cf-ipcity') || firstHeader(headers, 'x-vercel-ip-city');
    const hdrRegion = firstHeader(headers, 'cf-region') || firstHeader(headers, 'x-vercel-ip-country-region');
    const hdrPostal = firstHeader(headers, 'cf-postal-code') || firstHeader(headers, 'x-vercel-ip-postal-code');
    const hdrLat = parseFiniteNumber(
      firstHeader(headers, 'cf-iplatitude') || firstHeader(headers, 'x-vercel-ip-latitude'),
      -90,
      90,
    );
    const hdrLon = parseFiniteNumber(
      firstHeader(headers, 'cf-iplongitude') || firstHeader(headers, 'x-vercel-ip-longitude'),
      -180,
      180,
    );

    const countryCodeRaw = hdrCountryCode || clientEdge?.countryCode || null;
    const countryCode = countryCodeRaw ? sanitizePlainText(countryCodeRaw, 4).toUpperCase() : null;
    const cityRaw = hdrCityRaw || clientEdge?.city || null;
    const regionRaw = hdrRegion || clientEdge?.region || null;
    const postalRaw = hdrPostal || clientEdge?.postalCode || null;
    const lat = hdrLat ?? parseFiniteNumber(clientEdge?.latitude, -90, 90);
    const lon = hdrLon ?? parseFiniteNumber(clientEdge?.longitude, -180, 180);

    if (!countryCode && !cityRaw && lat === null) return null;

    let city: string | null = cityRaw ? sanitizePlainText(cityRaw, 100) : null;
    if (city) {
      try {
        city = decodeURIComponent(city);
      } catch {
        // Keep raw
      }
    }

    const country =
      (clientEdge?.country ? sanitizePlainText(clientEdge.country, 80) : null) || countryCodeToName(countryCode);

    return {
      countryCode,
      country,
      region: regionRaw ? sanitizePlainText(regionRaw, 100) : null,
      city,
      postalCode: postalRaw ? sanitizePlainText(postalRaw, 24) : null,
      latitude: lat,
      longitude: lon,
    };
  }

  private async resolveGeo(input: HeartbeatInput, ipAddress: string | null, ctx: RequestLocationContext): Promise<GeoResult> {
    const browserTimezone = input.timezone ? sanitizePlainText(input.timezone, 80) : null;
    const lat = parseFiniteNumber(input.latitude, -90, 90);
    const lon = parseFiniteNumber(input.longitude, -180, 180);
    const accuracyMeters = parseFiniteNumber(input.accuracyMeters, 0, 500_000);

    // 1. Exact browser GPS / Wi-Fi geolocation (highest precision — typically 10–100m!)
    if (lat !== null && lon !== null) {
      const [rev, ipGeo] = await Promise.all([this.reverseGeocode(lat, lon), this.lookupIpGeo(ipAddress)]);
      return {
        country: rev.country ?? ipGeo?.country ?? null,
        countryCode: rev.countryCode ?? ipGeo?.countryCode ?? null,
        region: rev.region ?? ipGeo?.region ?? null,
        city: rev.city ?? ipGeo?.city ?? null,
        district: rev.district ?? null,
        postalCode: rev.postalCode ?? ipGeo?.postalCode ?? null,
        isp: ipGeo?.isp ?? null,
        latitude: Number(lat.toFixed(6)),
        longitude: Number(lon.toFixed(6)),
        timezone: browserTimezone ?? ipGeo?.timezone ?? null,
        locationSource: 'BROWSER_GPS',
        accuracyMeters: accuracyMeters !== null ? Math.round(accuracyMeters) : null,
      };
    }

    // 2. Vercel/Cloudflare Edge Geo + IP Geo enrichment (captures ISP & postal code too)
    const edge = this.extractEdgeHeaderGeo(ctx.headers, input.edgeGeo);
    const ipGeo = await this.lookupIpGeo(ipAddress);

    if (edge && edge.city && typeof edge.latitude === 'number' && typeof edge.longitude === 'number') {
      return {
        country: edge.country ?? ipGeo?.country ?? null,
        countryCode: edge.countryCode ?? ipGeo?.countryCode ?? null,
        region: edge.region ?? ipGeo?.region ?? null,
        city: edge.city ?? ipGeo?.city ?? null,
        district: null,
        postalCode: edge.postalCode ?? ipGeo?.postalCode ?? null,
        isp: ipGeo?.isp ?? null,
        latitude: Number(edge.latitude.toFixed(5)),
        longitude: Number(edge.longitude.toFixed(5)),
        timezone: browserTimezone ?? ipGeo?.timezone ?? null,
        locationSource: 'EDGE_HEADER',
        accuracyMeters: null,
      };
    }

    if (ipGeo && (ipGeo.city || ipGeo.country || ipGeo.latitude !== null)) {
      return {
        country: ipGeo.country ?? edge?.country ?? null,
        countryCode: ipGeo.countryCode ?? edge?.countryCode ?? null,
        region: ipGeo.region ?? edge?.region ?? null,
        city: ipGeo.city ?? edge?.city ?? null,
        district: null,
        postalCode: ipGeo.postalCode ?? edge?.postalCode ?? null,
        isp: ipGeo.isp ?? null,
        latitude: ipGeo.latitude ?? edge?.latitude ?? null,
        longitude: ipGeo.longitude ?? edge?.longitude ?? null,
        timezone: browserTimezone ?? ipGeo.timezone ?? null,
        locationSource: 'IP_GEO',
        accuracyMeters: null,
      };
    }

    if (edge) {
      return {
        country: edge.country ?? null,
        countryCode: edge.countryCode ?? null,
        region: edge.region ?? null,
        city: edge.city ?? null,
        district: null,
        postalCode: edge.postalCode ?? null,
        isp: null,
        latitude: edge.latitude ?? null,
        longitude: edge.longitude ?? null,
        timezone: browserTimezone,
        locationSource: 'EDGE_HEADER',
        accuracyMeters: null,
      };
    }

    return {
      country: null,
      countryCode: null,
      region: null,
      city: null,
      district: null,
      postalCode: null,
      isp: null,
      latitude: null,
      longitude: null,
      timezone: browserTimezone,
      locationSource: isPrivateOrLoopbackIp(ipAddress) ? 'LOCAL_NETWORK' : 'UNRESOLVED',
      accuracyMeters: null,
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
    const geo = await this.resolveGeo(input, ipAddress, ctx);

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
          ...(geo.isp ? { isp: geo.isp } : {}),
        };
        if (!preserveGps) {
          data.country = geo.country ?? existing.country ?? null;
          data.countryCode = geo.countryCode ?? existing.countryCode ?? null;
          data.region = geo.region ?? existing.region ?? null;
          data.city = geo.city ?? existing.city ?? null;
          data.district = geo.district ?? (geo.locationSource === 'BROWSER_GPS' ? null : existing.district ?? null);
          data.postalCode = geo.postalCode ?? existing.postalCode ?? null;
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
        district: geo.district,
        city: geo.city,
        region: geo.region,
        postalCode: geo.postalCode,
        country: geo.country,
        countryCode: geo.countryCode,
        isp: geo.isp,
        latitude: geo.latitude,
        longitude: geo.longitude,
        timezone: geo.timezone,
        locationSource: geo.locationSource,
        accuracyMeters: geo.accuracyMeters,
      },
    };
  }

  /**
   * Tracks real-time anonymous website visitors (excluding crawlers/bots and /admin routes)
   * with the same GPS + Edge Geo + IP Geo precision pipeline.
   */
  async recordVisitorHeartbeat(input: VisitorHeartbeatInput, ctx: RequestLocationContext) {
    const ua = ctx.userAgent ?? '';
    if (ua && BOT_UA_RE.test(ua)) {
      return { ok: true, skipped: 'bot' };
    }

    const rawVisitorId = sanitizePlainText(input.visitorId ?? '', 64).replace(/[^a-zA-Z0-9_-]/g, '');
    if (rawVisitorId.length < 8) {
      return { ok: false, skipped: 'invalid_visitor_id' };
    }

    const currentPath = sanitizePlainText(input.path ?? '/', 200) || '/';
    // Never count private admin portal browsing as public website visitors
    if (currentPath.startsWith('/admin')) {
      return { ok: true, skipped: 'admin_route' };
    }

    const now = new Date();
    const ipAddress = normalizeIp(ctx.ip, ctx.headers);
    const referrer = cleanReferrer(input.referrer);
    const screenSize = input.screenSize ? sanitizePlainText(input.screenSize, 32) : null;
    const language = input.language ? sanitizePlainText(input.language, 32) : null;
    const geo = await this.resolveGeo(input, ipAddress, ctx);

    const existing = await this.prisma.websiteVisitor.findUnique({
      where: { visitorId: rawVisitorId },
    });

    if (existing) {
      const preserveGps = existing.locationSource === 'BROWSER_GPS' && geo.locationSource !== 'BROWSER_GPS';
      const pathChanged = Boolean(input.isNavigation) || (existing.currentPath ?? '') !== currentPath;
      const updateData: Record<string, unknown> = {
        lastHeartbeatAt: now,
        currentPath,
        ...(pathChanged ? { pageViews: { increment: 1 } } : {}),
        ...(ipAddress ? { ipAddress } : {}),
        ...(ua ? { userAgent: ua.slice(0, 300) } : {}),
        ...(screenSize ? { screenSize } : {}),
        ...(language ? { language } : {}),
        ...(!existing.referrer && referrer ? { referrer } : {}),
        ...(geo.isp ? { isp: geo.isp } : {}),
      };

      if (!preserveGps) {
        updateData.country = geo.country ?? existing.country ?? null;
        updateData.countryCode = geo.countryCode ?? existing.countryCode ?? null;
        updateData.region = geo.region ?? existing.region ?? null;
        updateData.city = geo.city ?? existing.city ?? null;
        updateData.district = geo.district ?? (geo.locationSource === 'BROWSER_GPS' ? null : existing.district ?? null);
        updateData.postalCode = geo.postalCode ?? existing.postalCode ?? null;
        updateData.latitude = geo.latitude ?? existing.latitude ?? null;
        updateData.longitude = geo.longitude ?? existing.longitude ?? null;
        updateData.timezone = geo.timezone ?? existing.timezone ?? null;
        updateData.locationSource = geo.locationSource;
        updateData.accuracyMeters = geo.accuracyMeters;
      }

      await this.prisma.websiteVisitor.update({
        where: { id: existing.id },
        data: updateData as never,
      });
    } else {
      await this.prisma.websiteVisitor.create({
        data: {
          visitorId: rawVisitorId,
          ipAddress,
          country: geo.country,
          countryCode: geo.countryCode,
          region: geo.region,
          city: geo.city,
          district: geo.district,
          postalCode: geo.postalCode,
          isp: geo.isp,
          latitude: geo.latitude,
          longitude: geo.longitude,
          timezone: geo.timezone,
          locationSource: geo.locationSource,
          accuracyMeters: geo.accuracyMeters,
          currentPath,
          landingPath: currentPath,
          referrer,
          pageViews: 1,
          userAgent: ua ? ua.slice(0, 300) : null,
          screenSize,
          language,
          firstSeenAt: now,
          lastHeartbeatAt: now,
        },
      });
    }

    this.emitChanged();

    return {
      ok: true,
      recordedAt: now.toISOString(),
      locationSource: geo.locationSource,
    };
  }

  async getLiveLocationsSnapshot(): Promise<LiveLocationsSnapshot> {
    const nowMs = Date.now();
    const visitorCutoff = new Date(nowMs - VISITOR_RETENTION_DAYS * 24 * 60 * 60_000);
    const startOfTodayMs = new Date().setUTCHours(0, 0, 0, 0);

    const [users, sessions, rawVisitors] = await Promise.all([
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
      this.prisma.websiteVisitor.findMany({
        where: { lastHeartbeatAt: { gte: visitorCutoff } },
        orderBy: { lastHeartbeatAt: 'desc' },
        take: 250,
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
        district: latest?.district ?? null,
        postalCode: latest?.postalCode ?? null,
        isp: latest?.isp ?? null,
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

    const visitors: LiveWebsiteVisitor[] = rawVisitors.map((v) => ({
      id: v.id,
      visitorId: v.visitorId,
      presenceStatus: computePresenceStatus(v.lastHeartbeatAt, null, nowMs),
      ipAddress: v.ipAddress ?? null,
      country: v.country ?? null,
      countryCode: v.countryCode ?? null,
      region: v.region ?? null,
      city: v.city ?? null,
      district: v.district ?? null,
      postalCode: v.postalCode ?? null,
      isp: v.isp ?? null,
      latitude: v.latitude ?? null,
      longitude: v.longitude ?? null,
      timezone: v.timezone ?? null,
      locationSource: v.locationSource ?? null,
      accuracyMeters: v.accuracyMeters ?? null,
      currentPath: v.currentPath ?? null,
      landingPath: v.landingPath ?? null,
      referrer: v.referrer ?? null,
      pageViews: v.pageViews,
      userAgent: v.userAgent ?? null,
      screenSize: v.screenSize ?? null,
      language: v.language ?? null,
      firstSeenAt: new Date(v.firstSeenAt).toISOString(),
      lastHeartbeatAt: new Date(v.lastHeartbeatAt).toISOString(),
    }));

    visitors.sort((a, b) => {
      if (rank[a.presenceStatus] !== rank[b.presenceStatus]) return rank[a.presenceStatus] - rank[b.presenceStatus];
      return new Date(b.lastHeartbeatAt).getTime() - new Date(a.lastHeartbeatAt).getTime();
    });

    const countries = new Set(
      [...clients, ...visitors].map((x) => x.countryCode || x.country).filter(Boolean),
    );
    const gpsPinned =
      clients.filter((c) => c.locationSource === 'BROWSER_GPS').length +
      visitors.filter((v) => v.locationSource === 'BROWSER_GPS').length;

    return {
      generatedAt: new Date(nowMs).toISOString(),
      summary: {
        totalClients: clients.length,
        online: clients.filter((c) => c.presenceStatus === 'ONLINE').length,
        idle: clients.filter((c) => c.presenceStatus === 'IDLE').length,
        offline: clients.filter((c) => c.presenceStatus === 'OFFLINE').length,
        countries: countries.size,
        totalVisitors: visitors.length,
        visitorsOnline: visitors.filter((v) => v.presenceStatus === 'ONLINE').length,
        visitorsIdle: visitors.filter((v) => v.presenceStatus === 'IDLE').length,
        visitorsToday: visitors.filter((v) => new Date(v.lastHeartbeatAt).getTime() >= startOfTodayMs).length,
        gpsPinned,
      },
      clients,
      visitors,
    };
  }
}
