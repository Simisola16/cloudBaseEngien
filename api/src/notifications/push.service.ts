import { HttpStatus, Injectable } from '@nestjs/common';
import * as webpush from 'web-push';
import { sanitizePlainText } from '@cloudbase/security';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AppError } from '../common/errors';
import { logger } from '../telemetry';

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  type?: string;
  unreadCount?: number;
}

function inferDeviceLabel(ua?: string | null): string {
  const s = ua ?? '';
  if (/iPhone/i.test(s)) return 'iPhone';
  if (/iPad/i.test(s)) return 'iPad';
  if (/Android/i.test(s)) {
    const match = s.match(/Android [^;]+;\s*([^)]+)\)/i);
    const model = match?.[1]?.split(' Build')[0]?.trim();
    return model ? `Android (${model.slice(0, 28)})` : 'Android Phone';
  }
  if (/Macintosh|Mac OS/i.test(s)) return 'Mac Browser';
  if (/Windows/i.test(s)) return 'Windows Browser';
  if (/Linux/i.test(s)) return 'Linux Browser';
  return 'Mobile / Web Device';
}

@Injectable()
export class PushService {
  private cachedVapid: VapidKeys | null = null;
  private loadingVapid: Promise<VapidKeys> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
  ) {}

  /**
   * Resolves a persistent VAPID keypair:
   * 1. Uses VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY env vars if explicitly configured.
   * 2. Otherwise loads or auto-generates an encrypted keypair stored in Postgres SystemSetting
   *    so Web Push works out-of-the-box and survives container restarts without losing subscriptions.
   */
  async getVapidKeys(): Promise<VapidKeys> {
    if (this.cachedVapid) return this.cachedVapid;
    if (this.loadingVapid) return this.loadingVapid;

    this.loadingVapid = (async () => {
      const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:support@databaseorbit.com';
      const envPub = process.env.VAPID_PUBLIC_KEY?.trim();
      const envPriv = process.env.VAPID_PRIVATE_KEY?.trim();
      if (envPub && envPriv) {
        const keys: VapidKeys = { publicKey: envPub, privateKey: envPriv, subject };
        this.cachedVapid = keys;
        return keys;
      }

      const existing = await this.prisma.systemSetting.findUnique({
        where: { key: 'push.vapidKeys' },
      });
      if (existing?.value && typeof existing.value === 'object') {
        const val = existing.value as { publicKey?: string; encryptedPrivateKey?: string };
        if (val.publicKey && val.encryptedPrivateKey) {
          try {
            const dec = this.appConfig.cipher.decryptJson<{ privateKey?: string }>(val.encryptedPrivateKey);
            if (dec?.privateKey) {
              const keys: VapidKeys = {
                publicKey: val.publicKey,
                privateKey: dec.privateKey,
                subject,
              };
              this.cachedVapid = keys;
              return keys;
            }
          } catch (err) {
            logger.warn({ err: (err as Error).message }, 'Could not decrypt stored VAPID key; regenerating');
          }
        }
      }

      const generated = webpush.generateVAPIDKeys();
      const encryptedPrivateKey = this.appConfig.cipher.encryptJson({ privateKey: generated.privateKey });

      await this.prisma.systemSetting.upsert({
        where: { key: 'push.vapidKeys' },
        update: {
          value: { publicKey: generated.publicKey, encryptedPrivateKey } as never,
        },
        create: {
          key: 'push.vapidKeys',
          value: { publicKey: generated.publicKey, encryptedPrivateKey } as never,
          description: 'Encrypted VAPID keypair for Admin Support Desk PWA Web Push notifications.',
        },
      });

      const keys: VapidKeys = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject,
      };
      this.cachedVapid = keys;
      logger.info('Generated persistent VAPID keypair for Admin Support Desk Web Push');
      return keys;
    })();

    try {
      return await this.loadingVapid;
    } finally {
      this.loadingVapid = null;
    }
  }

  async getStatusForUser(userId: string) {
    const [keys, devices] = await Promise.all([
      this.getVapidKeys(),
      this.prisma.adminPushSubscription.findMany({
        where: { userId },
        orderBy: { updatedAt: 'desc' },
        take: 20,
      }),
    ]);

    return {
      configured: true,
      publicKey: keys.publicKey,
      deviceCount: devices.length,
      devices: devices.map((d) => ({
        id: d.id,
        endpoint: d.endpoint,
        deviceLabel: d.deviceLabel || inferDeviceLabel(d.userAgent),
        lastSuccessAt: d.lastSuccessAt,
        lastError: d.lastError,
        updatedAt: d.updatedAt,
      })),
    };
  }

  async subscribe(
    userId: string,
    body: {
      endpoint?: string;
      keys?: { p256dh?: string; auth?: string };
      deviceLabel?: string;
    },
    userAgent?: string,
  ) {
    const endpoint = String(body?.endpoint ?? '').trim();
    const p256dh = String(body?.keys?.p256dh ?? '').trim();
    const auth = String(body?.keys?.auth ?? '').trim();

    if (!endpoint.startsWith('https://') || endpoint.length > 1500) {
      throw new AppError('VALIDATION_FAILED', 'Valid HTTPS push subscription endpoint is required.', HttpStatus.BAD_REQUEST);
    }
    if (!p256dh || !auth) {
      throw new AppError('VALIDATION_FAILED', 'Push subscription encryption keys (p256dh and auth) are required.', HttpStatus.BAD_REQUEST);
    }

    const label = sanitizePlainText(body?.deviceLabel ?? '', 60) || inferDeviceLabel(userAgent);
    const cleanUa = userAgent ? userAgent.slice(0, 400) : null;

    const saved = await this.prisma.adminPushSubscription.upsert({
      where: { endpoint },
      update: {
        userId,
        p256dh,
        auth,
        userAgent: cleanUa,
        deviceLabel: label,
        lastError: null,
      },
      create: {
        userId,
        endpoint,
        p256dh,
        auth,
        userAgent: cleanUa,
        deviceLabel: label,
      },
    });

    return {
      id: saved.id,
      deviceLabel: saved.deviceLabel,
      subscribed: true,
    };
  }

  async unsubscribe(userId: string, body: { endpoint?: string; id?: string }) {
    if (body?.id) {
      await this.prisma.adminPushSubscription.deleteMany({
        where: { id: body.id, userId },
      });
      return { unsubscribed: true };
    }
    if (body?.endpoint) {
      await this.prisma.adminPushSubscription.deleteMany({
        where: { endpoint: body.endpoint.trim(), userId },
      });
      return { unsubscribed: true };
    }
    return { unsubscribed: false };
  }

  async sendToUser(
    userId: string,
    payload: PushNotificationPayload,
  ): Promise<{ sent: number; failed: number; total: number }> {
    if (this.appConfig.config.isTest) {
      return { sent: 0, failed: 0, total: 0 };
    }

    const subs = await this.prisma.adminPushSubscription.findMany({
      where: { userId },
      take: 25,
    });
    if (subs.length === 0) {
      return { sent: 0, failed: 0, total: 0 };
    }

    const vapid = await this.getVapidKeys();
    const bodyJson = JSON.stringify({
      title: payload.title,
      body: payload.body,
      url: payload.url || '/admin/support',
      tag: payload.tag || payload.type || 'orbit-support',
      type: payload.type || 'admin.support',
      unreadCount: payload.unreadCount,
      timestamp: Date.now(),
    });

    let sent = 0;
    let failed = 0;

    await Promise.all(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            bodyJson,
            {
              TTL: 60 * 60 * 12,
              urgency: 'high',
              vapidDetails: {
                subject: vapid.subject,
                publicKey: vapid.publicKey,
                privateKey: vapid.privateKey,
              },
            },
          );
          sent += 1;
          await this.prisma.adminPushSubscription
            .update({
              where: { id: sub.id },
              data: { lastSuccessAt: new Date(), lastError: null },
            })
            .catch(() => {});
        } catch (err: any) {
          failed += 1;
          const statusCode = Number(err?.statusCode ?? 0);
          const message = String(err?.body || err?.message || 'Push delivery failed').slice(0, 240);
          if (statusCode === 404 || statusCode === 410) {
            await this.prisma.adminPushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
          } else {
            await this.prisma.adminPushSubscription
              .update({
                where: { id: sub.id },
                data: { lastError: message },
              })
              .catch(() => {});
          }
          logger.warn({ userId, subId: sub.id, statusCode, err: message }, 'Web Push delivery error');
        }
      }),
    );

    return { sent, failed, total: subs.length };
  }

  async sendTestPush(userId: string) {
    const unreadCount = await this.prisma.notification.count({
      where: { userId, readAt: null, type: { startsWith: 'admin.' } },
    });
    return this.sendToUser(userId, {
      title: 'Orbit Support Desk Connected',
      body: 'Push notifications are active on this device. Incoming client chats and tickets will alert you instantly.',
      url: '/admin/support?test=1',
      tag: `orbit-test-${Date.now()}`,
      type: 'admin.push.test',
      unreadCount: Math.max(1, unreadCount),
    });
  }
}
