import { Injectable, HttpStatus } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { verifyAccessToken } from '@cloudbase/auth';
import {
  ASSISTANT_STARTER_PROMPTS,
  BUILTIN_TRAINING_DOCS,
  ORBITO_NAME,
  formatUsd,
  queryTrainedKnowledge,
  type AssistantDoc,
  type AssistantReply,
} from '@cloudbase/shared';
import { sanitizePlainText } from '@cloudbase/security';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AuditService } from '../audit/audit.service';
import { EmailService } from '../notifications/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AppError } from '../common/errors';

const CUSTOM_TRAINING_SETTING_KEY = 'assistant.custom_training_docs';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

@Injectable()
export class AssistantService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
    private readonly emailService: EmailService,
    private readonly notifications: NotificationsService,
  ) {}

  private async resolveOptionalUser(authHeader?: string, orgHeader?: string) {
    if (!authHeader?.startsWith('Bearer ')) return null;
    try {
      const payload = verifyAccessToken(authHeader.slice(7).trim(), this.appConfig.config.authSecret);
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { id: true, email: true, name: true, deletedAt: true },
      });
      if (!user || user.deletedAt) return null;
      let organizationId: string | null = null;
      let organizationName: string | null = null;
      if (orgHeader) {
        const mem = await this.prisma.organizationMember.findUnique({
          where: { organizationId_userId: { organizationId: orgHeader, userId: user.id } },
          include: { organization: { select: { id: true, name: true, deletedAt: true } } },
        });
        if (mem && !mem.organization.deletedAt) {
          organizationId = mem.organization.id;
          organizationName = mem.organization.name;
        }
      }
      if (!organizationId) {
        const first = await this.prisma.organizationMember.findFirst({
          where: { userId: user.id, organization: { deletedAt: null } },
          include: { organization: { select: { id: true, name: true } } },
          orderBy: { createdAt: 'asc' },
        });
        if (first) {
          organizationId = first.organization.id;
          organizationName = first.organization.name;
        }
      }
      return { userId: user.id, email: user.email, name: user.name, organizationId, organizationName };
    } catch {
      return null;
    }
  }

  private async notifyAdminsInApp(input: {
    type: string;
    title: string;
    body: string;
    metadata: Record<string, unknown>;
  }) {
    const admins = await this.prisma.user.findMany({
      where: { role: { in: ['SUPER_ADMIN', 'PLATFORM_ADMIN', 'SUPPORT_AGENT'] }, deletedAt: null },
      select: { id: true },
      take: 20,
    });
    await Promise.all(
      admins.map((a) =>
        this.notifications
          .create({
            userId: a.id,
            type: input.type,
            title: input.title,
            body: input.body,
            metadata: input.metadata,
            sendEmail: false,
          })
          .catch(() => {}),
      ),
    );
  }

  async getCustomDocs(): Promise<AssistantDoc[]> {
    try {
      const setting = await this.prisma.systemSetting.findUnique({
        where: { key: CUSTOM_TRAINING_SETTING_KEY },
      });
      if (setting && Array.isArray(setting.value)) {
        return (setting.value as unknown as AssistantDoc[]).map((d) => ({ ...d, isCustom: true }));
      }
    } catch {
      // Fallback safely if table not yet seeded
    }
    return [];
  }

  private async saveCustomDocs(docs: AssistantDoc[], updatedById: string): Promise<void> {
    await this.prisma.systemSetting.upsert({
      where: { key: CUSTOM_TRAINING_SETTING_KEY },
      update: { value: docs as never, updatedById },
      create: {
        key: CUSTOM_TRAINING_SETTING_KEY,
        value: docs as never,
        description: `Custom admin-trained Q&A knowledge documents for ${ORBITO_NAME} (Database Orbit AI).`,
        updatedById,
      },
    });
  }

  async listKnowledge() {
    const custom = await this.getCustomDocs();
    return {
      assistantName: ORBITO_NAME,
      stats: {
        builtInCount: BUILTIN_TRAINING_DOCS.length,
        customCount: custom.length,
        totalCount: BUILTIN_TRAINING_DOCS.length + custom.length,
        externalLlmConfigured: Boolean(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY),
      },
      customDocs: custom,
      builtInDocs: BUILTIN_TRAINING_DOCS.map((d) => ({
        id: d.id,
        category: d.category,
        title: d.title,
        keywords: d.keywords,
      })),
    };
  }

  async trainDocument(
    actorId: string,
    input: {
      id?: string;
      title: string;
      category?: string;
      keywords?: string[];
      answer: string;
      sourceTitle?: string;
      sourceHref?: string;
    },
  ): Promise<AssistantDoc> {
    const title = sanitizePlainText(input.title ?? '', 140);
    const answer = sanitizePlainText(input.answer ?? '', 4000);
    if (title.length < 3 || answer.length < 10) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Training title (min 3 chars) and answer (min 10 chars) are required.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const custom = await this.getCustomDocs();
    const keywords =
      Array.isArray(input.keywords) && input.keywords.length > 0
        ? input.keywords.map((k) => sanitizePlainText(k, 40).toLowerCase()).filter(Boolean)
        : title
            .toLowerCase()
            .split(/\s+/)
            .filter((w) => w.length >= 3);

    const doc: AssistantDoc = {
      id: input.id?.trim() || `custom-${randomUUID().slice(0, 8)}`,
      category: sanitizePlainText(input.category || 'Custom Knowledge', 40),
      title,
      keywords,
      answer,
      sources:
        input.sourceHref && input.sourceHref.startsWith('/')
          ? [{ title: sanitizePlainText(input.sourceTitle || title, 80), href: input.sourceHref }]
          : [{ title: 'Cloud VPS Plans', href: '/vps' }],
      followUps: ASSISTANT_STARTER_PROMPTS.slice(0, 2),
      isCustom: true,
    };

    const next = [...custom.filter((d) => d.id !== doc.id), doc];
    await this.saveCustomDocs(next, actorId);

    await this.audit.log({
      actorId,
      action: 'admin.assistant.trained',
      resourceType: 'AssistantDoc',
      resourceId: doc.id,
      metadata: { title: doc.title, category: doc.category },
    });

    return doc;
  }

  async deleteCustomDocument(actorId: string, id: string): Promise<{ deleted: true }> {
    const custom = await this.getCustomDocs();
    const next = custom.filter((d) => d.id !== id);
    await this.saveCustomDocs(next, actorId);
    await this.audit.log({
      actorId,
      action: 'admin.assistant.doc_deleted',
      resourceType: 'AssistantDoc',
      resourceId: id,
    });
    return { deleted: true };
  }

  private async buildLiveContextNote(query: string): Promise<string | undefined> {
    const q = query.toLowerCase();
    const notes: string[] = [];

    if (/vps|server|price|pricing|cost|plan|package|tier|cpu|ram|ssd|windows|linux|usd|buy|order/.test(q)) {
      try {
        const vpsPlans = await this.prisma.vpsPlan.findMany({
          where: { isActive: true, isPublic: true },
          orderBy: [{ sortOrder: 'asc' }, { monthlyPriceCents: 'asc' }],
        });
        if (vpsPlans.length > 0) {
          const lines = vpsPlans.map((p) => {
            const ramGb = Math.round((p.ramMb / 1024) * 10) / 10;
            const linuxPrice = `${formatUsd(p.monthlyPriceCents, { showCents: false })}/mo`;
            const winNote =
              p.windowsMonthlyPriceCents != null && p.windowsMonthlyPriceCents !== p.monthlyPriceCents
                ? ` (Windows ${formatUsd(p.windowsMonthlyPriceCents, { showCents: false })}/mo)`
                : '';
            return `- **${p.name}** — **${linuxPrice}**${winNote} · ${p.vcpu} vCPU · ${ramGb} GB RAM · ${p.diskGb.toLocaleString('en-US')} GB SSD`;
          });
          notes.push(`_Live Cloud VPS plans currently available on Database Orbit:_\n${lines.join('\n')}`);
        }
      } catch {
        // Ignore if DB unavailable
      }
    }

    return notes.length > 0 ? notes.join('\n\n') : undefined;
  }

  async chat(
    message: string,
    opts?: { authHeader?: string; orgHeader?: string; isAuthenticated?: boolean },
  ): Promise<AssistantReply> {
    const clean = sanitizePlainText(message ?? '', 1200);
    if (!clean) {
      throw new AppError('VALIDATION_FAILED', 'Please enter a message.', HttpStatus.BAD_REQUEST);
    }

    const [resolvedUser, customDocs, liveNote] = await Promise.all([
      this.resolveOptionalUser(opts?.authHeader, opts?.orgHeader),
      this.getCustomDocs(),
      this.buildLiveContextNote(clean),
    ]);

    const isAuthenticated = Boolean(resolvedUser) || Boolean(opts?.isAuthenticated);
    const ragResult = queryTrainedKnowledge(clean, customDocs, liveNote, { isAuthenticated });
    return {
      ...ragResult,
      mode: 'trained-rag',
    };
  }

  private cleanTranscriptLine(raw: string, maxLen = 280): string {
    const plain = sanitizePlainText(String(raw ?? ''), 1200)
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (plain.length <= maxLen) return plain;
    const sliced = plain.slice(0, maxLen);
    const lastSpace = sliced.lastIndexOf(' ');
    return `${(lastSpace > maxLen * 0.6 ? sliced.slice(0, lastSpace) : sliced).trim()}…`;
  }

  async requestHumanHandoff(
    input: {
      email?: string;
      name?: string;
      message?: string;
      transcript?: Array<{ role: string; text: string }>;
    },
    opts?: { authHeader?: string; orgHeader?: string },
  ) {
    const authed = await this.resolveOptionalUser(opts?.authHeader, opts?.orgHeader);
    const cleanMessage = sanitizePlainText(input?.message ?? '', 3000);
    const cleanedTurns: string[] = [];
    if (Array.isArray(input?.transcript)) {
      let lastOrbitoText = '';
      for (const m of input.transcript.slice(-8)) {
        const isUser = m.role === 'user';
        const lineText = this.cleanTranscriptLine(String(m.text ?? ''), isUser ? 400 : 280);
        if (!lineText) continue;
        // Skip duplicate consecutive boilerplate assistant greetings
        if (!isUser && lineText === lastOrbitoText) continue;
        if (!isUser) lastOrbitoText = lineText;
        cleanedTurns.push(`${isUser ? 'Client' : ORBITO_NAME}: ${lineText}`);
      }
    }
    const transcriptSummary = cleanedTurns.join('\n');

    const fullBody = [
      cleanMessage || 'Requested live human assistance via Orbito AI.',
      transcriptSummary ? `\n--- Recent Orbito Conversation ---\n${transcriptSummary}` : '',
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 5800);

    // Authenticated customer: open a real priority support ticket tied to their workspace
    if (authed && authed.organizationId) {
      const subject = sanitizePlainText(
        cleanMessage ? `Orbito Handoff: ${cleanMessage.slice(0, 80)}` : 'Live Human Support Request (via Orbito)',
        180,
      );
      const ticketCategory = /billing|invoice|refund|payment|card|charge|price/i.test(cleanMessage)
        ? 'BILLING'
        : 'TECHNICAL';
      const ticket = await this.prisma.supportTicket.create({
        data: {
          organizationId: authed.organizationId,
          createdById: authed.userId,
          subject,
          category: ticketCategory,
          priority: 'NORMAL',
          status: 'OPEN',
        },
      });
      await this.prisma.supportMessage.create({
        data: {
          ticketId: ticket.id,
          authorId: authed.userId,
          body: fullBody,
          isInternal: false,
          attachments: [] as never,
        },
      });

      void this.emailService
        .sendSupportTicketCreatedEmail({
          to: authed.email,
          name: authed.name || 'Customer',
          ticketId: ticket.id,
          subject: ticket.subject,
          category: ticketCategory,
          priority: 'NORMAL',
        })
        .catch(() => {});

      void this.emailService
        .sendAdminClientTicketAlertEmail({
          isReply: false,
          ticketId: ticket.id,
          subject: ticket.subject,
          category: ticketCategory,
          priority: 'NORMAL',
          clientName: authed.name || 'Customer',
          clientEmail: authed.email,
          organizationName: authed.organizationName ?? undefined,
          message: fullBody,
        })
        .catch(() => {});

      void this.notifyAdminsInApp({
        type: 'admin.ticket.created',
        title: `Orbito human handoff: ${authed.name || authed.email}`,
        body: cleanMessage ? cleanMessage.slice(0, 180) : 'Customer requested a human specialist via Orbito.',
        metadata: { ticketId: ticket.id, href: `/admin/support?ticket=${encodeURIComponent(ticket.id)}` },
      }).catch(() => {});

      return {
        received: true,
        kind: 'ticket' as const,
        email: authed.email,
        ticketId: ticket.id,
      };
    }

    // Guest without an account: require a valid active email address
    const cleanEmail = String(input?.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(cleanEmail)) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Please enter a valid active email address so our human support team can reply to you directly.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const cleanName =
      sanitizePlainText(input?.name ?? '', 100) ||
      cleanEmail.split('@')[0].replace(/[._-]+/g, ' ').trim().slice(0, 60) ||
      'Website Visitor';

    const lead = await this.prisma.contactSalesLead.create({
      data: {
        name: cleanName,
        email: cleanEmail,
        company: 'Orbito Live Support Request',
        teamSize: 'Guest Visitor',
        message: fullBody.slice(0, 4000),
      },
    });

    void this.emailService
      .sendContactSalesConfirmationEmail({
        to: cleanEmail,
        name: cleanName,
        company: 'Database Orbit Support',
      })
      .catch(() => {});

    void this.emailService
      .sendAdminClientInquiryAlertEmail({
        clientName: cleanName,
        clientEmail: cleanEmail,
        company: 'Orbito Live Support Request (No Account Yet)',
        teamSize: 'Guest Visitor',
        message: fullBody.slice(0, 4000),
      })
      .catch(() => {});

    void this.notifyAdminsInApp({
      type: 'admin.lead.created',
      title: `Human support request from ${cleanEmail}`,
      body: cleanMessage
        ? `${cleanName} (${cleanEmail}): ${cleanMessage.slice(0, 180)}`
        : `${cleanName} (${cleanEmail}) requested a human specialist via Orbito.`,
      metadata: { leadId: lead.id, href: `/admin/support?tab=leads&lead=${encodeURIComponent(lead.id)}` },
    }).catch(() => {});

    return {
      received: true,
      kind: 'guest_email' as const,
      email: cleanEmail,
      leadId: lead.id,
      guestChatToken: this.signGuestChatToken(lead.id),
    };
  }

  private signGuestChatToken(leadId: string): string {
    const sig = createHmac('sha256', this.appConfig.config.authSecret)
      .update(`guest-agent-chat:${leadId}`)
      .digest('base64url');
    return `${leadId}.${sig}`;
  }

  private verifyGuestChatToken(token: string): string {
    const raw = String(token ?? '').trim();
    const dot = raw.lastIndexOf('.');
    if (dot <= 0) {
      throw new AppError('UNAUTHORIZED', 'Invalid agent chat session token.', HttpStatus.UNAUTHORIZED);
    }
    const leadId = raw.slice(0, dot);
    const providedSig = raw.slice(dot + 1);
    const expectedSig = createHmac('sha256', this.appConfig.config.authSecret)
      .update(`guest-agent-chat:${leadId}`)
      .digest('base64url');
    const a = Buffer.from(providedSig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppError('UNAUTHORIZED', 'Invalid agent chat session token.', HttpStatus.UNAUTHORIZED);
    }
    return leadId;
  }

  async getGuestAgentChat(token: string) {
    const leadId = this.verifyGuestChatToken(token);
    const lead = await this.prisma.contactSalesLead.findUnique({ where: { id: leadId } });
    if (!lead) {
      throw new AppError('NOT_FOUND', 'Agent chat session not found.', HttpStatus.NOT_FOUND);
    }

    const events = await this.prisma.auditLog.findMany({
      where: {
        action: { in: ['admin.lead.replied', 'guest.lead.message'] },
        resourceType: 'ContactSalesLead',
        resourceId: lead.id,
      },
      orderBy: { createdAt: 'asc' },
    });

    const initialBody = lead.message.split(/\s*---\s*Recent Orbito Conversation\s*---\s*/i)[0]?.trim() || lead.message;
    const messages: Array<{
      id: string;
      sender: 'client' | 'agent';
      authorName: string;
      body: string;
      createdAt: string;
    }> = [
      {
        id: `lead-init-${lead.id}`,
        sender: 'client',
        authorName: lead.name || 'You',
        body: initialBody,
        createdAt: lead.createdAt.toISOString(),
      },
    ];

    for (const ev of events) {
      const meta = (ev.metadata ?? {}) as Record<string, unknown>;
      const text = typeof meta.message === 'string' ? meta.message.trim() : '';
      if (!text) continue;
      if (ev.action === 'admin.lead.replied') {
        messages.push({
          id: ev.id,
          sender: 'agent',
          authorName: typeof meta.replyAuthor === 'string' && meta.replyAuthor ? meta.replyAuthor : 'Database Orbit Agent',
          body: text,
          createdAt: ev.createdAt.toISOString(),
        });
      } else if (ev.action === 'guest.lead.message') {
        messages.push({
          id: ev.id,
          sender: 'client',
          authorName: lead.name || 'You',
          body: text,
          createdAt: ev.createdAt.toISOString(),
        });
      }
    }

    return {
      leadId: lead.id,
      email: lead.email,
      name: lead.name,
      status: lead.status,
      messages,
    };
  }

  async postGuestAgentChatMessage(token: string, body: { message?: string }) {
    const leadId = this.verifyGuestChatToken(token);
    const lead = await this.prisma.contactSalesLead.findUnique({ where: { id: leadId } });
    if (!lead) {
      throw new AppError('NOT_FOUND', 'Agent chat session not found.', HttpStatus.NOT_FOUND);
    }

    const cleanMessage = sanitizePlainText(body?.message ?? '', 3000);
    if (!cleanMessage) {
      throw new AppError('VALIDATION_FAILED', 'Please enter a message.', HttpStatus.BAD_REQUEST);
    }

    const created = await this.prisma.auditLog.create({
      data: {
        action: 'guest.lead.message',
        resourceType: 'ContactSalesLead',
        resourceId: lead.id,
        metadata: {
          email: lead.email,
          senderName: lead.name,
          message: cleanMessage,
        } as never,
      },
    });

    if (lead.status !== 'NEW') {
      await this.prisma.contactSalesLead.update({
        where: { id: lead.id },
        data: { status: 'NEW' },
      });
    }

    void this.emailService
      .sendAdminClientInquiryAlertEmail({
        clientName: lead.name,
        clientEmail: lead.email,
        company: 'Live Agent Chat Follow-Up (Guest)',
        teamSize: 'Guest Visitor',
        message: cleanMessage,
      })
      .catch(() => {});

    void this.notifyAdminsInApp({
      type: 'admin.lead.created',
      title: `Live chat message from ${lead.email}`,
      body: `${lead.name} (${lead.email}): ${cleanMessage.slice(0, 180)}`,
      metadata: { leadId: lead.id, href: `/admin/support?tab=leads&lead=${encodeURIComponent(lead.id)}` },
    }).catch(() => {});

    return {
      id: created.id,
      sender: 'client' as const,
      authorName: lead.name || 'You',
      body: cleanMessage,
      createdAt: created.createdAt.toISOString(),
    };
  }

  getSuggestions() {
    return { assistantName: ORBITO_NAME, suggestions: ASSISTANT_STARTER_PROMPTS };
  }
}
