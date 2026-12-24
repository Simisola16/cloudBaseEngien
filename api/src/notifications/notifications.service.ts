import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { EmailService } from './email.service';

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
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
