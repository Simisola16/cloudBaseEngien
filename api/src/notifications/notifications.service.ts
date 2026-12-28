import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { EmailService } from './email.service';
import { PushService } from './push.service';

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    @Optional() private readonly pushService?: PushService,
  ) {}

  async create(input: {
    userId?: string | null;
    organizationId?: string | null;
    type: string;
    title: string;
    body?: string;
    metadata?: Record<string, unknown>;
    /** Automatically deliver a branded Database Orbit email alongside the in-app alert (defaults to true). */
    sendEmail?: boolean;
  }) {
    const notification = await this.prisma.notification.create({
      data: {
        userId: input.userId ?? null,
        organizationId: input.organizationId ?? null,
        type: input.type,
        title: input.title,
        body: input.body ?? null,
        metadata: (input.metadata ?? {}) as never,
      },
    });

    if (input.sendEmail !== false && this.emailService.isConfigured) {
      void this.deliverEmailForNotification(input).catch(() => {});
    }

    // Automatically deliver native phone Web Push notifications for Admin Support & Operations alerts
    if (this.pushService && input.userId && input.type.startsWith('admin.')) {
      const targetUserId = input.userId;
      const href =
        typeof input.metadata?.href === 'string' && input.metadata.href.startsWith('/')
          ? input.metadata.href
          : '/admin/support';
      const tag =
        typeof input.metadata?.ticketId === 'string'
          ? `ticket-${input.metadata.ticketId}`
          : typeof input.metadata?.leadId === 'string'
            ? `lead-${input.metadata.leadId}`
            : input.type;
      void this.prisma.notification
        .count({ where: { userId: targetUserId, readAt: null, type: { startsWith: 'admin.' } } })
        .then((unreadCount) =>
          this.pushService!.sendToUser(targetUserId, {
            title: input.title,
            body: input.body || 'Open Orbit Support Desk to view and reply.',
            url: href,
            tag,
            type: input.type,
            unreadCount,
          }),
        )
        .catch(() => {});
    }

    return notification;
  }

  private async deliverEmailForNotification(input: {
    userId?: string | null;
    organizationId?: string | null;
    type: string;
    title: string;
    body?: string;
  }) {
    const recipients = new Set<string>();
    let organizationName: string | undefined;

    if (input.userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: input.userId },
        select: { email: true },
      });
      if (user?.email) recipients.add(user.email);
    }

    if (input.organizationId) {
      const org = await this.prisma.organization.findUnique({
        where: { id: input.organizationId },
        include: { owner: { select: { email: true } } },
      });
      if (org) {
        organizationName = org.name;
        if (input.type.startsWith('billing.') && org.billingEmail) {
          recipients.add(org.billingEmail);
        }
        if (recipients.size === 0 && org.owner?.email) {
          recipients.add(org.owner.email);
        }
      }
    }

    if (recipients.size === 0) return;

    await this.emailService.sendNotificationEmail({
      to: Array.from(recipients),
      type: input.type,
      title: input.title,
      body: input.body,
      organizationName,
    });
  }
}
