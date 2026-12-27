import { Injectable } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { AppConfigService } from '../common/config.service';
import { logger } from '../telemetry';

export type EmailChannel = 'billing' | 'security' | 'support' | 'notifications';

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface SendEmailInput {
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  channel?: EmailChannel;
  replyTo?: string;
  attachments?: EmailAttachment[];
}

export interface SendEmailResult {
  sent: boolean;
  configured: boolean;
  provider: 'resend' | 'smtp' | 'none';
  recipient: string;
  messageId?: string;
  message: string;
}

export interface EmailBadge {
  label: string;
  tone: 'blue' | 'green' | 'amber' | 'red' | 'slate';
}

export interface EmailTranscriptTurn {
  speaker: string;
  isAssistant?: boolean;
  text: string;
}

export interface EmailLayoutOptions {
  preheader: string;
  heading: string;
  intro: string;
  badge?: EmailBadge;
  rows?: Array<{ label: string; value: string; highlight?: boolean; monospace?: boolean }>;
  bodyParagraphs?: string[];
  callout?: { title: string; body: string; tone?: 'info' | 'warning' | 'danger' | 'success' };
  transcript?: { title?: string; turns: EmailTranscriptTurn[] };
  cta?: { label: string; url: string };
  secondaryNote?: string;
  footerCategory?: string;
}

function escapeHtml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatHtmlLines(raw: string): string {
  return escapeHtml(raw).replace(/\r?\n/g, '<br />');
}

function stripMarkdownPlain(raw: string): string {
  return String(raw ?? '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitClientMessageAndTranscript(rawMessage: string): {
  primaryMessage: string;
  turns: EmailTranscriptTurn[];
} {
  const markerRe = /\s*---\s*Recent Orbito Conversation\s*---\s*/i;
  const parts = String(rawMessage ?? '').split(markerRe);
  const primaryMessage = (parts[0] ?? '').trim() || String(rawMessage ?? '').trim();
  if (parts.length < 2 || !parts[1]?.trim()) {
    return { primaryMessage, turns: [] };
  }

  const transcriptRaw = parts.slice(1).join('\n').trim();
  // Support both newline-separated turns and legacy single-line flattened transcripts
  const turnSplitRe = /(?:^|\n|\s+)(?=(?:Visitor|Client|Customer|User|Orbito)\s*:)/gi;
  const chunks = transcriptRaw
    .split(turnSplitRe)
    .map((c) => c.trim())
    .filter(Boolean);

  const turns: EmailTranscriptTurn[] = [];
  for (const chunk of chunks) {
    const match = /^(Visitor|Client|Customer|User|Orbito)\s*:\s*([\s\S]+)$/i.exec(chunk);
    if (match) {
      const rawSpeaker = match[1].toLowerCase();
      const isAssistant = rawSpeaker === 'orbito';
      const cleanedText = stripMarkdownPlain(match[2]);
      if (!cleanedText) continue;
      // Avoid repeating identical consecutive assistant greetings
      const prev = turns[turns.length - 1];
      if (isAssistant && prev?.isAssistant && prev.text === cleanedText) continue;
      turns.push({
        speaker: isAssistant ? 'Orbito AI' : 'Client',
        isAssistant,
        text: cleanedText,
      });
    } else if (turns.length > 0) {
      turns[turns.length - 1].text = `${turns[turns.length - 1].text}\n${stripMarkdownPlain(chunk)}`.trim();
    } else {
      turns.push({ speaker: 'Transcript', isAssistant: false, text: stripMarkdownPlain(chunk) });
    }
  }

  return { primaryMessage, turns };
}

function sanitizeHeader(raw: string): string {
  return String(raw ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function isDeliverableEmail(email: string): boolean {
  const e = email.trim().toLowerCase();
  if (!e || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return false;
  if (e.endsWith('.internal') || e.endsWith('.local') || e.endsWith('.example')) return false;
  return true;
}

const BADGE_STYLES: Record<EmailBadge['tone'], { bg: string; color: string }> = {
  blue: { bg: '#1E3A8A', color: '#93C5FD' },
  green: { bg: '#065F46', color: '#6EE7B7' },
  amber: { bg: '#78350F', color: '#FCD34D' },
  red: { bg: '#7F1D1D', color: '#FCA5A5' },
  slate: { bg: '#1E293B', color: '#CBD5E1' },
};

const CALLOUT_STYLES: Record<'info' | 'warning' | 'danger' | 'success', { bg: string; border: string; title: string; text: string }> = {
  info: { bg: '#EFF6FF', border: '#BFDBFE', title: '#1E40AF', text: '#1E3A8A' },
  warning: { bg: '#FFFBEB', border: '#FDE68A', title: '#92400E', text: '#78350F' },
  danger: { bg: '#FEF2F2', border: '#FECACA', title: '#991B1B', text: '#7F1D1D' },
  success: { bg: '#ECFDF5', border: '#A7F3D0', title: '#065F46', text: '#064E3B' },
};

@Injectable()
export class EmailService {
  constructor(private readonly appConfig: AppConfigService) {}

  get isConfigured(): boolean {
    const email = this.appConfig.config.email;
    return Boolean(email.apiKey || (email.smtp?.host && email.smtp?.user && email.smtp?.pass));
  }

  private get webUrl(): string {
    return this.appConfig.config.webPublicUrl.replace(/\/$/, '');
  }

  get adminRecipients(): string[] {
    const configured = this.appConfig.config.email.adminNotificationEmails ?? [];
    const fallback = ['olamilekanmuhayad@yahoo.com', 'villagecoders7@gmail.com'];
    const merged = configured.length > 0 ? configured : fallback;
    return Array.from(new Set(merged.map((e) => e.trim().toLowerCase()).filter(isDeliverableEmail)));
  }

  private resolveSender(channel: EmailChannel = 'notifications'): { from: string; replyTo: string } {
    const configuredFrom = this.appConfig.config.email.from || 'Database Orbit <notifications@databaseorbit.com>';
    const usesDatabaseOrbit = /@databaseorbit\.com/i.test(configuredFrom);

    if (!usesDatabaseOrbit) {
      return {
        from: configuredFrom,
        replyTo: channel === 'billing' ? 'billing@databaseorbit.com' : 'support@databaseorbit.com',
      };
    }

    switch (channel) {
      case 'billing':
        return {
          from: 'Database Orbit Billing <billing@databaseorbit.com>',
          replyTo: 'billing@databaseorbit.com',
        };
      case 'security':
        return {
          from: 'Database Orbit Security <security@databaseorbit.com>',
          replyTo: 'support@databaseorbit.com',
        };
      case 'support':
        return {
          from: 'Database Orbit Support <support@databaseorbit.com>',
          replyTo: 'support@databaseorbit.com',
        };
      default:
        return {
          from: 'Database Orbit <notifications@databaseorbit.com>',
          replyTo: 'support@databaseorbit.com',
        };
    }
  }

  /**
   * Renders the unified Database Orbit executive transactional email template.
   * Table-based layout optimized for Gmail, Apple Mail, Outlook, and mobile clients.
   */
  renderExecutiveEmail(opts: EmailLayoutOptions): { html: string; text: string } {
    const badgeHtml = opts.badge
      ? `<span style="display:inline-block;background:${BADGE_STYLES[opts.badge.tone].bg};color:${BADGE_STYLES[opts.badge.tone].color};font-size:11px;font-weight:700;padding:4px 10px;border-radius:4px;letter-spacing:0.06em;text-transform:uppercase;">${escapeHtml(opts.badge.label)}</span>`
      : '';

    const rowsHtml =
      opts.rows && opts.rows.length > 0
        ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:8px;margin:0 0 24px;">
            ${opts.rows
              .map((row, idx) => {
                const isLast = idx === opts.rows!.length - 1;
                const border = isLast ? '' : 'border-bottom:1px solid #E2E8F0;';
                const valColor = row.highlight ? '#3978F6' : '#0F172A';
                const valSize = row.highlight ? '15px' : '13px';
                const valWeight = row.highlight ? '700' : '600';
                const fontFamily = row.monospace
                  ? "font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;"
                  : '';
                return `<tr>
                  <td style="padding:13px 18px;${border}font-size:13px;color:#64748B;">${escapeHtml(row.label)}</td>
                  <td align="right" style="padding:13px 18px;${border}font-size:${valSize};font-weight:${valWeight};color:${valColor};${fontFamily}">${escapeHtml(row.value)}</td>
                </tr>`;
              })
              .join('')}
          </table>`
        : '';

    const paragraphsHtml = (opts.bodyParagraphs ?? [])
      .map(
        (p) =>
          `<p style="margin:0 0 16px;font-size:14px;line-height:1.65;color:#334155;">${escapeHtml(p)}</p>`,
      )
      .join('');

    const calloutHtml = opts.callout
      ? (() => {
          const st = CALLOUT_STYLES[opts.callout.tone ?? 'info'];
          return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${st.bg};border:1px solid ${st.border};border-radius:8px;margin:0 0 22px;">
            <tr>
              <td style="padding:16px 18px;">
                <div style="font-size:11px;font-weight:700;color:${st.title};letter-spacing:0.06em;text-transform:uppercase;margin-bottom:6px;">${escapeHtml(opts.callout.title)}</div>
                <div style="font-size:14px;line-height:1.65;color:${st.text};word-break:break-word;">${formatHtmlLines(opts.callout.body)}</div>
              </td>
            </tr>
          </table>`;
        })()
      : '';

    const transcriptHtml =
      opts.transcript && opts.transcript.turns.length > 0
        ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:8px;margin:0 0 24px;overflow:hidden;">
            <tr>
              <td style="padding:11px 16px;background:#F1F5F9;border-bottom:1px solid #E2E8F0;">
                <span style="font-size:11px;font-weight:700;color:#475569;letter-spacing:0.06em;text-transform:uppercase;">${escapeHtml(opts.transcript.title || 'Orbito AI Conversation Context')}</span>
                <span style="font-size:11px;color:#64748B;margin-left:6px;">(${opts.transcript.turns.length} message${opts.transcript.turns.length === 1 ? '' : 's'})</span>
              </td>
            </tr>
            ${opts.transcript.turns
              .map((turn, idx) => {
                const isLast = idx === opts.transcript!.turns.length - 1;
                const border = isLast ? '' : 'border-bottom:1px solid #E2E8F0;';
                const rowBg = turn.isAssistant ? '#FFFFFF' : '#F8FAFC';
                const badgeBg = turn.isAssistant ? '#DBEAFE' : '#E2E8F0';
                const badgeColor = turn.isAssistant ? '#1D4ED8' : '#334155';
                return `<tr>
                  <td style="padding:12px 16px;${border}background:${rowBg};">
                    <div style="margin-bottom:5px;">
                      <span style="display:inline-block;background:${badgeBg};color:${badgeColor};font-size:10px;font-weight:700;padding:2px 7px;border-radius:4px;letter-spacing:0.05em;text-transform:uppercase;">${escapeHtml(turn.speaker)}</span>
                    </div>
                    <div style="font-size:13px;line-height:1.6;color:#334155;word-break:break-word;">${formatHtmlLines(turn.text)}</div>
                  </td>
                </tr>`;
              })
              .join('')}
          </table>`
        : '';

    const ctaHtml = opts.cta
      ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 22px;">
          <tr>
            <td style="border-radius:6px;background:#3978F6;">
              <a href="${escapeHtml(opts.cta.url)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 24px;font-size:13px;font-weight:600;color:#FFFFFF;text-decoration:none;letter-spacing:0.01em;">${escapeHtml(opts.cta.label)}</a>
            </td>
          </tr>
        </table>
        <p style="margin:0 0 20px;font-size:12px;line-height:1.5;color:#64748B;word-break:break-all;">
          If the button doesn&rsquo;t open, copy and paste this URL into your browser:<br />
          <a href="${escapeHtml(opts.cta.url)}" style="color:#3978F6;text-decoration:underline;">${escapeHtml(opts.cta.url)}</a>
        </p>`
      : '';

    const secondaryNoteHtml = opts.secondaryNote
      ? `<p style="margin:0;font-size:12px;line-height:1.6;color:#64748B;">${escapeHtml(opts.secondaryNote)}</p>`
      : '';

    const year = new Date().getUTCFullYear();
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="color-scheme" content="light only" />
  <title>${escapeHtml(opts.heading)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F6FA;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Inter,Helvetica,Arial,sans-serif;color:#0F172A;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(opts.preheader)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F4F6FA;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;box-shadow:0 4px 16px rgba(8,17,31,0.06);">
          <tr>
            <td style="background:#08111F;padding:26px 32px;border-bottom:3px solid #3978F6;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="vertical-align:middle;">
                    <div style="font-size:19px;font-weight:700;color:#FFFFFF;letter-spacing:-0.02em;">Database <span style="color:#55A6FF;">Orbit</span></div>
                    <div style="font-size:10px;color:#A8B3C5;margin-top:4px;letter-spacing:0.08em;text-transform:uppercase;">Cloud VPS &amp; Infrastructure Platform</div>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    ${badgeHtml}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 32px 28px;">
              <h1 style="margin:0 0 10px;font-size:21px;font-weight:700;letter-spacing:-0.02em;color:#0F172A;">${escapeHtml(opts.heading)}</h1>
              <p style="margin:0 0 22px;font-size:14px;line-height:1.65;color:#475569;">${escapeHtml(opts.intro)}</p>
              ${rowsHtml}
              ${paragraphsHtml}
              ${calloutHtml}
              ${transcriptHtml}
              ${ctaHtml}
              ${secondaryNoteHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:20px 32px;background:#F8FAFC;border-top:1px solid #E2E8F0;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="font-size:11px;line-height:1.6;color:#64748B;">
                    <strong style="color:#334155;">Database Orbit</strong> &middot; Cloud VPS &amp; Infrastructure Platform<br />
                    ${escapeHtml(opts.footerCategory || 'Transactional platform notification')} &middot;
                    <a href="https://databaseorbit.com" style="color:#3978F6;text-decoration:none;">databaseorbit.com</a> &middot;
                    <a href="mailto:support@databaseorbit.com" style="color:#3978F6;text-decoration:none;">support@databaseorbit.com</a><br />
                    &copy; ${year} Database Orbit. All rights reserved.
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const textLines: string[] = [
      'DATABASE ORBIT',
      '========================================',
      opts.heading,
      '',
      opts.intro,
      '',
    ];
    if (opts.rows && opts.rows.length > 0) {
      for (const r of opts.rows) {
        textLines.push(`${r.label}: ${r.value}`);
      }
      textLines.push('');
    }
    if (opts.bodyParagraphs && opts.bodyParagraphs.length > 0) {
      for (const p of opts.bodyParagraphs) {
        textLines.push(p, '');
      }
    }
    if (opts.callout) {
      textLines.push(`[${opts.callout.title}]`, opts.callout.body, '');
    }
    if (opts.transcript && opts.transcript.turns.length > 0) {
      textLines.push(`[${opts.transcript.title || 'Orbito AI Conversation Context'}]`);
      for (const t of opts.transcript.turns) {
        textLines.push(`${t.speaker}: ${t.text}`);
      }
      textLines.push('');
    }
    if (opts.cta) {
      textLines.push(`${opts.cta.label}: ${opts.cta.url}`, '');
    }
    if (opts.secondaryNote) {
      textLines.push(opts.secondaryNote, '');
    }
    textLines.push('— Database Orbit (https://databaseorbit.com | support@databaseorbit.com)');

    return { html, text: textLines.join('\n') };
  }

  async send(input: SendEmailInput): Promise<SendEmailResult> {
    const rawRecipients = Array.isArray(input.to) ? input.to : [input.to];
    const recipients = Array.from(new Set(rawRecipients.map((r) => r.trim().toLowerCase()).filter(isDeliverableEmail)));
    const primaryRecipient = recipients[0] ?? rawRecipients[0] ?? '';

    if (recipients.length === 0) {
      return {
        sent: false,
        configured: this.isConfigured,
        provider: 'none',
        recipient: primaryRecipient,
        message: 'Skipped non-deliverable or internal email address.',
      };
    }

    if (this.appConfig.config.isTest) {
      return {
        sent: false,
        configured: this.isConfigured,
        provider: 'none',
        recipient: primaryRecipient,
        message: 'Email delivery is skipped in test mode.',
      };
    }

    const emailCfg = this.appConfig.config.email;
    const sender = this.resolveSender(input.channel);
    const subject = sanitizeHeader(input.subject);
    const replyTo = sanitizeHeader(input.replyTo || sender.replyTo);

    // 1. Prefer Resend HTTP API when EMAIL_PROVIDER_API_KEY is configured
    if (emailCfg.apiKey) {
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${emailCfg.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            from: sender.from,
            to: recipients,
            reply_to: replyTo,
            subject,
            html: input.html,
            text: input.text,
            attachments: (input.attachments ?? []).map((a) => ({
              filename: a.filename,
              content: a.content.toString('base64'),
              content_type: a.contentType,
            })),
          }),
          signal: AbortSignal.timeout(15_000),
        });
        const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
        if (!res.ok) {
          logger.warn({ status: res.status, to: recipients, err: json.message }, 'Resend email delivery failed');
          return {
            sent: false,
            configured: true,
            provider: 'resend',
            recipient: primaryRecipient,
            message: json.message || `Email provider returned HTTP ${res.status}`,
          };
        }
        return {
          sent: true,
          configured: true,
          provider: 'resend',
          recipient: primaryRecipient,
          messageId: json.id,
          message: `Email delivered to ${recipients.join(', ')}.`,
        };
      } catch (err) {
        logger.warn({ to: recipients, err: (err as Error).message }, 'Resend email request error');
        return {
          sent: false,
          configured: true,
          provider: 'resend',
          recipient: primaryRecipient,
          message: (err as Error).message,
        };
      }
    }

    // 2. Fallback to standard SMTP (Brevo, Zoho, Amazon SES, Postmark, Mailgun, Gmail App Password)
    if (emailCfg.smtp?.host && emailCfg.smtp?.user && emailCfg.smtp?.pass) {
      try {
        const transporter = nodemailer.createTransport({
          host: emailCfg.smtp.host,
          port: emailCfg.smtp.port,
          secure: emailCfg.smtp.secure,
          auth: {
            user: emailCfg.smtp.user,
            pass: emailCfg.smtp.pass,
          },
        });
        const info = await transporter.sendMail({
          from: sender.from,
          replyTo,
          to: recipients.join(', '),
          subject,
          text: input.text,
          html: input.html,
          attachments: (input.attachments ?? []).map((a) => ({
            filename: a.filename,
            content: a.content,
            contentType: a.contentType,
          })),
        });
        return {
          sent: true,
          configured: true,
          provider: 'smtp',
          recipient: primaryRecipient,
          messageId: info.messageId,
          message: `Email delivered to ${recipients.join(', ')}.`,
        };
      } catch (err) {
        logger.warn({ to: recipients, err: (err as Error).message }, 'SMTP email delivery failed');
        return {
          sent: false,
          configured: true,
          provider: 'smtp',
          recipient: primaryRecipient,
          message: (err as Error).message,
        };
      }
    }

    // 3. Honest unconfigured reporting — never fakes email delivery
    return {
      sent: false,
      configured: false,
      provider: 'none',
      recipient: primaryRecipient,
      message:
        'Email delivery is awaiting EMAIL_PROVIDER_API_KEY (Resend) or SMTP credentials on the server.',
    };
  }

  // ────────────────────────── Executive Transactional Templates ──────────────────────────

  buildInvoiceEmailTemplate(params: {
    invoiceNumber: string;
    organizationName: string;
    planName: string;
    amountPaidFormatted: string;
    issuedDate: string;
    periodLabel: string;
    status: string;
    invoicesUrl: string;
  }): { subject: string; html: string; text: string } {
    const subject = `Database Orbit Invoice #${params.invoiceNumber} — ${params.amountPaidFormatted} USD (${params.status})`;
    const rendered = this.renderExecutiveEmail({
      preheader: `Official PDF receipt for ${params.organizationName}: ${params.amountPaidFormatted} USD paid.`,
      heading: `Invoice #${params.invoiceNumber}`,
      intro: `Thank you for building on Database Orbit. Your official PDF invoice receipt for ${params.organizationName} is attached to this email.`,
      badge: {
        label: params.status,
        tone: params.status.toUpperCase() === 'PAID' ? 'green' : 'blue',
      },
      rows: [
        { label: 'Workspace', value: params.organizationName },
        { label: 'Plan', value: params.planName },
        { label: 'Billing Period', value: params.periodLabel },
        { label: 'Issued Date', value: params.issuedDate },
        { label: 'Total Paid (USD)', value: `${params.amountPaidFormatted} USD`, highlight: true },
      ],
      cta: { label: 'View All Invoices in Console', url: params.invoicesUrl },
      secondaryNote: 'All Database Orbit charges are billed in USD. Keep this email and the attached PDF for your accounting records.',
      footerCategory: 'Official Billing & Invoice Notification',
    });
    return { subject, ...rendered };
  }

  async sendWelcomeVerifyEmail(params: {
    to: string;
    name: string;
    organizationName: string;
    verificationToken: string;
  }): Promise<SendEmailResult> {
    const verifyUrl = `${this.webUrl}/auth/verify-email?token=${encodeURIComponent(params.verificationToken)}`;
    const rendered = this.renderExecutiveEmail({
      preheader: 'Verify your email address to activate your Database Orbit workspace.',
      heading: `Welcome to Database Orbit, ${params.name}`,
      intro: `Your workspace "${params.organizationName}" has been created. Please verify your email address before signing in to activate your Database Orbit account.`,
      badge: { label: 'Verify Email', tone: 'blue' },
      rows: [
        { label: 'Account Email', value: params.to },
        { label: 'Workspace', value: params.organizationName },
        { label: 'Link Expires', value: '24 hours' },
      ],
      cta: { label: 'Verify Email Address', url: verifyUrl },
      secondaryNote: 'If you did not create a Database Orbit account, you can safely ignore this email.',
      footerCategory: 'Account & Security Notification',
    });
    return this.send({
      to: params.to,
      subject: 'Verify your Database Orbit email address',
      channel: 'security',
      ...rendered,
    });
  }

  async sendEmailVerifiedEmail(params: { to: string; name: string }): Promise<SendEmailResult> {
    const rendered = this.renderExecutiveEmail({
      preheader: 'Your Database Orbit account is verified and ready to deploy.',
      heading: 'Your email is verified',
      intro: `Hi ${params.name}, your Database Orbit account is now fully active. You can provision managed databases, manage team access, and configure billing directly from your console.`,
      badge: { label: 'Verified', tone: 'green' },
      cta: { label: 'Open Database Orbit Console', url: `${this.webUrl}/dashboard` },
      footerCategory: 'Account Notification',
    });
    return this.send({
      to: params.to,
      subject: 'Your Database Orbit account is active',
      channel: 'notifications',
      ...rendered,
    });
  }

  async sendPasswordResetEmail(params: { to: string; name: string; resetToken: string }): Promise<SendEmailResult> {
    const resetUrl = `${this.webUrl}/auth/reset-password?token=${encodeURIComponent(params.resetToken)}`;
    const rendered = this.renderExecutiveEmail({
      preheader: 'Reset your Database Orbit password — valid for 60 minutes.',
      heading: 'Password reset requested',
      intro: `Hi ${params.name}, we received a request to reset the password for your Database Orbit account (${params.to}).`,
      badge: { label: 'Security', tone: 'amber' },
      callout: {
        title: 'Security Notice',
        body: 'This reset link expires in 60 minutes and can only be used once. If you did not request a password reset, no action is needed and your password remains unchanged.',
        tone: 'warning',
      },
      cta: { label: 'Reset Password', url: resetUrl },
      footerCategory: 'Account Security Notification',
    });
    return this.send({
      to: params.to,
      subject: 'Reset your Database Orbit password',
      channel: 'security',
      ...rendered,
    });
  }

  async sendPasswordChangedEmail(params: { to: string; name: string }): Promise<SendEmailResult> {
    const rendered = this.renderExecutiveEmail({
      preheader: 'Your Database Orbit password was changed and active sessions were signed out.',
      heading: 'Your password has been updated',
      intro: `Hi ${params.name}, the password on your Database Orbit account (${params.to}) was successfully changed.`,
      badge: { label: 'Password Updated', tone: 'green' },
      callout: {
        title: 'All Active Sessions Signed Out',
        body: 'For your protection, all previously active sessions were revoked. If you did not authorize this change, contact security@databaseorbit.com immediately.',
        tone: 'info',
      },
      cta: { label: 'Sign In to Console', url: `${this.webUrl}/auth/sign-in` },
      footerCategory: 'Account Security Notification',
    });
    return this.send({
      to: params.to,
      subject: 'Security alert: your Database Orbit password was changed',
      channel: 'security',
      ...rendered,
    });
  }

  async sendTeamInvitationEmail(params: {
    to: string;
    inviterName: string;
    organizationName: string;
    role: string;
    inviteToken: string;
  }): Promise<SendEmailResult> {
    const acceptUrl = `${this.webUrl}/auth/accept-invite?token=${encodeURIComponent(params.inviteToken)}`;
    const roleLabel = params.role.replace(/_/g, ' ');
    const rendered = this.renderExecutiveEmail({
      preheader: `${params.inviterName} invited you to join ${params.organizationName} on Database Orbit.`,
      heading: `You're invited to ${params.organizationName}`,
      intro: `${params.inviterName} has invited you to collaborate in the "${params.organizationName}" workspace on Database Orbit.`,
      badge: { label: 'Team Invite', tone: 'blue' },
      rows: [
        { label: 'Workspace', value: params.organizationName },
        { label: 'Invited By', value: params.inviterName },
        { label: 'Assigned Role', value: roleLabel },
        { label: 'Invitation Valid', value: '7 days' },
      ],
      cta: { label: 'Accept Invitation & Set Password', url: acceptUrl },
      secondaryNote:
        'Click the button above to create your login password and access the company workspace (or sign in if you already have a Database Orbit account with this email).',
      footerCategory: 'Workspace Collaboration Notification',
    });
    return this.send({
      to: params.to,
      subject: `${params.inviterName} invited you to ${params.organizationName} on Database Orbit`,
      channel: 'notifications',
      ...rendered,
    });
  }

  async sendPaymentMethodAddedEmail(params: {
    to: string;
    organizationName: string;
    brand: string;
    last4: string;
    isDefault: boolean;
  }): Promise<SendEmailResult> {
    const rendered = this.renderExecutiveEmail({
      preheader: `${params.brand} card ending in ${params.last4} was saved to ${params.organizationName}.`,
      heading: 'Payment card verified & saved',
      intro: `A debit or credit card was bank-verified ($0.00 settled) and added to Payment Settings for ${params.organizationName}.`,
      badge: { label: 'Card Verified', tone: 'green' },
      rows: [
        { label: 'Workspace', value: params.organizationName },
        { label: 'Card', value: `${params.brand} •••• ${params.last4}`, monospace: true },
        { label: 'Default Payment Method', value: params.isDefault ? 'Yes' : 'No' },
        { label: 'Amount Charged', value: '$0.00 USD' },
      ],
      cta: { label: 'Manage Payment Settings', url: `${this.webUrl}/dashboard/payment-settings` },
      secondaryNote: 'If you did not add this card, remove it immediately from Payment Settings and contact support@databaseorbit.com.',
      footerCategory: 'Billing & Security Notification',
    });
    return this.send({
      to: params.to,
      subject: `Payment card (${params.brand} •••• ${params.last4}) added to Database Orbit`,
      channel: 'billing',
      ...rendered,
    });
  }

  async sendSubscriptionCanceledEmail(params: {
    to: string;
    organizationName: string;
    planName: string;
    atPeriodEnd: boolean;
    periodEndDate?: string;
  }): Promise<SendEmailResult> {
    const rendered = this.renderExecutiveEmail({
      preheader: `Subscription cancellation confirmation for ${params.organizationName}.`,
      heading: params.atPeriodEnd ? 'Subscription scheduled to cancel' : 'Subscription canceled',
      intro: params.atPeriodEnd
        ? `Your Database Orbit ${params.planName} subscription for ${params.organizationName} has been scheduled to cancel at the end of the current billing period.`
        : `Your Database Orbit ${params.planName} subscription for ${params.organizationName} has been canceled.`,
      badge: { label: 'Canceled', tone: 'amber' },
      rows: [
        { label: 'Workspace', value: params.organizationName },
        { label: 'Plan', value: `Database Orbit ${params.planName}` },
        ...(params.periodEndDate ? [{ label: 'Access Continues Until', value: params.periodEndDate }] : []),
      ],
      cta: { label: 'Manage Billing in Console', url: `${this.webUrl}/dashboard/billing` },
      secondaryNote: 'You can resume your subscription anytime before the billing period ends.',
      footerCategory: 'Billing Notification',
    });
    return this.send({
      to: params.to,
      subject: `Database Orbit subscription update — ${params.planName}`,
      channel: 'billing',
      ...rendered,
    });
  }

  async sendSupportTicketCreatedEmail(params: {
    to: string;
    name: string;
    ticketId: string;
    subject: string;
    category: string;
    priority: string;
  }): Promise<SendEmailResult> {
    const shortId = params.ticketId.slice(-8).toUpperCase();
    const rendered = this.renderExecutiveEmail({
      preheader: `Support ticket #${shortId} received: ${params.subject}`,
      heading: `Support ticket #${shortId} received`,
      intro: `Hi ${params.name}, our engineering support team has received your request and will respond as soon as possible.`,
      badge: { label: 'Open', tone: 'blue' },
      rows: [
        { label: 'Ticket Reference', value: `#${shortId}`, monospace: true },
        { label: 'Subject', value: params.subject },
        { label: 'Category', value: params.category },
        { label: 'Priority', value: params.priority },
      ],
      cta: { label: 'View Ticket in Console', url: `${this.webUrl}/dashboard/support` },
      footerCategory: 'Technical Support Notification',
    });
    return this.send({
      to: params.to,
      subject: `[Ticket #${shortId}] ${params.subject}`,
      channel: 'support',
      ...rendered,
    });
  }

  async sendSupportTicketReplyEmail(params: {
    to: string;
    name: string;
    ticketId: string;
    ticketSubject: string;
    replyAuthor: string;
    replyBody: string;
  }): Promise<SendEmailResult> {
    const shortId = params.ticketId.slice(-8).toUpperCase();
    const rendered = this.renderExecutiveEmail({
      preheader: `New reply on Database Orbit ticket #${shortId} from ${params.replyAuthor}.`,
      heading: `New reply on Ticket #${shortId}`,
      intro: `Hi ${params.name}, ${params.replyAuthor} from Database Orbit Support replied to "${params.ticketSubject}".`,
      badge: { label: 'Staff Reply', tone: 'blue' },
      callout: {
        title: `Message from ${params.replyAuthor}`,
        body: params.replyBody.slice(0, 1500),
        tone: 'info',
      },
      cta: { label: 'Reply in Support Console', url: `${this.webUrl}/dashboard/support` },
      footerCategory: 'Technical Support Notification',
    });
    return this.send({
      to: params.to,
      subject: `Re: [Ticket #${shortId}] ${params.ticketSubject}`,
      channel: 'support',
      ...rendered,
    });
  }

  async sendContactSalesConfirmationEmail(params: {
    to: string;
    name: string;
    company: string;
  }): Promise<SendEmailResult> {
    const rendered = this.renderExecutiveEmail({
      preheader: 'We received your Database Orbit Enterprise inquiry.',
      heading: 'We received your inquiry',
      intro: `Hi ${params.name}, thank you for contacting Database Orbit regarding custom cloud database infrastructure for ${params.company}.`,
      badge: { label: 'Inquiry Received', tone: 'blue' },
      bodyParagraphs: [
        'Our team has received your message and will review your database workload, custom pricing requirements, and deployment goals before replying directly to your email.',
      ],
      cta: { label: 'Explore Database Orbit Docs', url: `${this.webUrl}/docs` },
      footerCategory: 'Client Inquiry Confirmation',
    });
    return this.send({
      to: params.to,
      subject: 'Database Orbit — We Received Your Inquiry',
      channel: 'support',
      ...rendered,
    });
  }

  async sendInquiryReplyEmail(params: {
    to: string;
    name: string;
    company?: string;
    subject: string;
    replyAuthor: string;
    replyBody: string;
    originalMessage?: string;
  }): Promise<SendEmailResult> {
    const rendered = this.renderExecutiveEmail({
      preheader: `${params.replyAuthor} from Database Orbit replied to your inquiry.`,
      heading: params.subject,
      intro: `Hi ${params.name}, thank you for reaching out to Database Orbit${params.company ? ` on behalf of ${params.company}` : ''}. Here is our response to your inquiry:`,
      badge: { label: 'Database Orbit Team', tone: 'blue' },
      callout: {
        title: `Response from ${params.replyAuthor}`,
        body: params.replyBody.slice(0, 4000),
        tone: 'info',
      },
      ...(params.originalMessage
        ? {
            bodyParagraphs: [
              `Your original message: "${params.originalMessage.slice(0, 400)}${params.originalMessage.length > 400 ? '…' : ''}"`,
            ],
          }
        : {}),
      cta: { label: 'Open Database Orbit Console', url: `${this.webUrl}/dashboard/billing` },
      secondaryNote: 'You can reply directly to this email or sign in to Database Orbit to continue the conversation.',
      footerCategory: 'Client Inquiry Response',
    });
    return this.send({
      to: params.to,
      subject: params.subject,
      channel: 'support',
      ...rendered,
    });
  }

  async sendCustomPlanAssignedEmail(params: {
    to: string;
    clientName?: string;
    organizationId?: string;
    organizationName: string;
    planName: string;
    amountCents: number;
    interval: string;
    activatedNow: boolean;
    periodEndDate?: string;
    note?: string;
  }): Promise<SendEmailResult> {
    const intervalLabel =
      params.interval === 'DAILY'
        ? 'day'
        : params.interval === 'WEEKLY'
          ? 'week'
          : params.interval === 'ANNUAL'
            ? 'year'
            : 'month';
    const formattedPrice =
      params.amountCents === 0
        ? '$0.00 USD (Complimentary)'
        : `$${(params.amountCents / 100).toFixed(2)} USD / ${intervalLabel}`;
    const greeting = params.clientName ? `Hi ${params.clientName}, ` : '';
    const orgQuery = params.organizationId ? `org=${encodeURIComponent(params.organizationId)}` : '';
    const billingUrl = params.activatedNow
      ? `${this.webUrl}/dashboard/billing${orgQuery ? `?${orgQuery}` : ''}`
      : `${this.webUrl}/dashboard/billing?${orgQuery ? `${orgQuery}&` : ''}payCustom=1`;

    const rendered = this.renderExecutiveEmail({
      preheader: params.activatedNow
        ? `Your custom ${params.planName} (${formattedPrice}) is now active for ${params.organizationName}.`
        : `Your custom ${params.planName} (${formattedPrice}) is ready for activation in Database Orbit Billing.`,
      heading: params.activatedNow ? 'Your custom plan is now active' : 'Your custom plan is ready',
      intro: params.activatedNow
        ? `${greeting}an administrator has assigned and activated a custom ${params.planName} for your workspace "${params.organizationName}".`
        : `${greeting}an administrator has assigned a custom ${params.planName} for your workspace "${params.organizationName}". Open Billing to review and activate your plan securely by card.`,
      badge: {
        label: params.activatedNow ? 'Plan Active' : 'Ready to Activate',
        tone: params.activatedNow ? 'green' : 'blue',
      },
      rows: [
        { label: 'Workspace', value: params.organizationName },
        { label: 'Assigned Plan', value: `Database Orbit ${params.planName}` },
        { label: 'Custom Price', value: formattedPrice, highlight: true },
        { label: 'Billing Interval', value: params.interval },
        { label: 'Status', value: params.activatedNow ? 'ACTIVE' : 'AWAITING PAYMENT' },
        ...(params.periodEndDate ? [{ label: 'Current Period Ends', value: params.periodEndDate }] : []),
      ],
      ...(params.note
        ? {
            callout: {
              title: 'Note from Database Orbit Administration',
              body: params.note,
              tone: 'info' as const,
            },
          }
        : {}),
      cta: {
        label: params.activatedNow ? 'Open Plan in Database Orbit' : 'Review & Pay in Billing',
        url: billingUrl,
      },
      secondaryNote: 'Questions about your custom plan? Reply directly to this email or reach us at support@databaseorbit.com.',
      footerCategory: 'Custom Plan & Billing Notification',
    });

    return this.send({
      to: params.to,
      subject: params.activatedNow
        ? `Database Orbit — Your Custom Plan (${formattedPrice}) Is Active`
        : `Database Orbit — Your Custom Plan Offer (${formattedPrice}) Is Ready`,
      channel: 'billing',
      ...rendered,
    });
  }

  async sendFreeTrialAssignedEmail(params: {
    to: string;
    clientName?: string;
    organizationId?: string;
    organizationName: string;
    startDateLabel: string;
    endDateLabel: string;
    durationDays: number;
    note?: string;
  }): Promise<SendEmailResult> {
    const greeting = params.clientName ? `Hi ${params.clientName}, ` : '';
    const orgQuery = params.organizationId ? `?org=${encodeURIComponent(params.organizationId)}` : '';
    const dashboardUrl = `${this.webUrl}/dashboard${orgQuery}`;

    const rendered = this.renderExecutiveEmail({
      preheader: `Your Free Trial for ${params.organizationName} is scheduled from ${params.startDateLabel} to ${params.endDateLabel} — no invoice or charge.`,
      heading: 'Your Free Trial Is Ready',
      intro: `${greeting}an administrator has assigned a complimentary Free Trial to your workspace "${params.organizationName}". No invoice has been generated and no payment card will be charged.`,
      badge: {
        label: 'Free Trial · No Invoice',
        tone: 'green',
      },
      rows: [
        { label: 'Workspace', value: params.organizationName },
        { label: 'Plan', value: 'Database Orbit Free Trial' },
        { label: 'Price', value: '$0.00 USD (No Invoice)', highlight: true },
        { label: 'Trial Starts', value: params.startDateLabel },
        { label: 'Trial Ends', value: params.endDateLabel },
        { label: 'Duration', value: `${params.durationDays} day${params.durationDays === 1 ? '' : 's'}` },
      ],
      ...(params.note
        ? {
            callout: {
              title: 'Note from Database Orbit Administration',
              body: params.note,
              tone: 'info' as const,
            },
          }
        : {}),
      cta: {
        label: 'Open Your Workspace',
        url: dashboardUrl,
      },
      secondaryNote: 'This Free Trial carries no invoice and will not auto-charge. Reach out anytime at support@databaseorbit.com.',
      footerCategory: 'Free Trial Notification',
    });

    return this.send({
      to: params.to,
      subject: `Database Orbit — Your Free Trial (${params.startDateLabel} – ${params.endDateLabel})`,
      channel: 'billing',
      ...rendered,
    });
  }

  async sendAdminClientInquiryAlertEmail(params: {
    clientName: string;
    clientEmail: string;
    company: string;
    teamSize?: string | null;
    message: string;
  }): Promise<SendEmailResult> {
    const recipients = this.adminRecipients;
    const { primaryMessage, turns } = splitClientMessageAndTranscript(params.message);
    const rendered = this.renderExecutiveEmail({
      preheader: `New client inquiry from ${params.clientName} (${params.company}).`,
      heading: 'New Client Inquiry Received',
      intro: `${params.clientName} from ${params.company} submitted a new inquiry on Database Orbit.`,
      badge: { label: 'New Inquiry', tone: 'amber' },
      rows: [
        { label: 'Client Name', value: params.clientName },
        { label: 'Client Email', value: params.clientEmail, monospace: true },
        { label: 'Company', value: params.company },
        ...(params.teamSize ? [{ label: 'Team Size', value: params.teamSize }] : []),
      ],
      callout: {
        title: 'Client Message',
        body: primaryMessage.slice(0, 2500),
        tone: 'info',
      },
      ...(turns.length > 0
        ? { transcript: { title: 'Orbito AI Conversation Context', turns } }
        : {}),
      cta: { label: 'Reply to Client in Admin Console', url: `${this.webUrl}/admin/support?tab=leads` },
      secondaryNote: 'You can reply directly from the Admin Support & Inquiries console (the client will receive a branded email automatically).',
      footerCategory: 'Admin Operations Alert',
    });
    return this.send({
      to: recipients,
      replyTo: params.clientEmail,
      subject: `[Database Orbit Inquiry] ${params.company} — ${params.clientName}`,
      channel: 'notifications',
      ...rendered,
    });
  }

  async sendAdminClientTicketAlertEmail(params: {
    isReply: boolean;
    ticketId: string;
    subject: string;
    category?: string;
    priority?: string;
    clientName: string;
    clientEmail: string;
    organizationName?: string;
    message: string;
  }): Promise<SendEmailResult> {
    const recipients = this.adminRecipients;
    const shortId = params.ticketId.slice(-8).toUpperCase();
    const { primaryMessage, turns } = splitClientMessageAndTranscript(params.message);
    const rendered = this.renderExecutiveEmail({
      preheader: params.isReply
        ? `Client reply on ticket #${shortId} from ${params.clientName}.`
        : `New support ticket #${shortId} from ${params.clientName}: ${params.subject}`,
      heading: params.isReply
        ? `New Client Reply on Ticket #${shortId}`
        : `New Support Ticket #${shortId}`,
      intro: params.isReply
        ? `${params.clientName} (${params.clientEmail}) posted a new reply on "${params.subject}".`
        : `${params.clientName} (${params.clientEmail}) opened a new support ticket on Database Orbit.`,
      badge: { label: params.isReply ? 'Client Reply' : 'New Ticket', tone: 'amber' },
      rows: [
        { label: 'Ticket Reference', value: `#${shortId}`, monospace: true },
        { label: 'Client', value: `${params.clientName} (${params.clientEmail})` },
        ...(params.organizationName ? [{ label: 'Workspace', value: params.organizationName }] : []),
        { label: 'Subject', value: params.subject },
        ...(params.category ? [{ label: 'Category', value: params.category }] : []),
        ...(params.priority ? [{ label: 'Priority', value: params.priority }] : []),
      ],
      callout: {
        title: 'Client Message',
        body: primaryMessage.slice(0, 2500),
        tone: 'info',
      },
      ...(turns.length > 0
        ? { transcript: { title: 'Orbito AI Conversation Context', turns } }
        : {}),
      cta: { label: 'Open & Reply in Admin Console', url: `${this.webUrl}/admin/support?ticket=${encodeURIComponent(params.ticketId)}` },
      secondaryNote: 'Replying from the Admin Support Console automatically emails the client and updates the ticket timeline.',
      footerCategory: 'Admin Operations Alert',
    });
    return this.send({
      to: recipients,
      replyTo: params.clientEmail,
      subject: params.isReply
        ? `[Client Reply #${shortId}] ${params.subject}`
        : `[New Ticket #${shortId}] ${params.subject}`,
      channel: 'notifications',
      ...rendered,
    });
  }

  async sendAccountStatusEmail(params: {
    to: string;
    name: string;
    suspended: boolean;
    reason?: string;
  }): Promise<SendEmailResult> {
    const rendered = this.renderExecutiveEmail({
      preheader: params.suspended
        ? 'Important notice regarding your Database Orbit account status.'
        : 'Your Database Orbit account has been reactivated.',
      heading: params.suspended ? 'Account suspended' : 'Account reactivated',
      intro: params.suspended
        ? `Hi ${params.name}, your Database Orbit account has been temporarily suspended by platform administration.`
        : `Hi ${params.name}, your Database Orbit account has been reactivated and full console access has been restored.`,
      badge: { label: params.suspended ? 'Suspended' : 'Active', tone: params.suspended ? 'red' : 'green' },
      ...(params.suspended && params.reason
        ? { callout: { title: 'Reason', body: params.reason, tone: 'danger' as const } }
        : {}),
      cta: {
        label: params.suspended ? 'Contact Support' : 'Sign In to Console',
        url: params.suspended ? 'mailto:support@databaseorbit.com' : `${this.webUrl}/auth/sign-in`,
      },
      footerCategory: 'Account Administration Notification',
    });
    return this.send({
      to: params.to,
      subject: params.suspended
        ? 'Important: Your Database Orbit account has been suspended'
        : 'Your Database Orbit account is active again',
      channel: 'security',
      ...rendered,
    });
  }

  async sendVpsReadyEmail(params: {
    to: string;
    organizationName: string;
    vpsId: string;
    label: string;
    planName: string;
    osName: string;
    osFamily: 'LINUX' | 'WINDOWS';
    regionName: string;
    mainIp: string;
    username: string;
    connectPort: number;
  }): Promise<SendEmailResult> {
    const protocol = params.osFamily === 'WINDOWS' ? 'Remote Desktop (RDP)' : 'SSH';
    const rendered = this.renderExecutiveEmail({
      preheader: `Your server "${params.label}" (${params.mainIp}) is live and ready to connect.`,
      heading: `Server "${params.label}" is Live`,
      intro: `Your ${params.osName} virtual server on Database Orbit Cloud is now running. Open your Database Orbit Console to reveal your encrypted ${params.username} password and manage power controls.`,
      badge: { label: 'Server Active', tone: 'green' },
      rows: [
        { label: 'Workspace', value: params.organizationName },
        { label: 'Plan', value: params.planName },
        { label: 'Operating System', value: params.osName },
        { label: 'Region', value: params.regionName },
        { label: 'IPv4 Address', value: params.mainIp, monospace: true },
        { label: 'Access', value: `${protocol} · ${params.username} (port ${params.connectPort})`, monospace: true },
      ],
      callout: {
        title: 'Security Notice',
        body: 'For your protection, your root/Administrator password is stored encrypted and never sent in plain email. Click below to reveal or copy it securely inside your console.',
        tone: 'info',
      },
      cta: {
        label: 'Open Server & Reveal Password',
        url: `${this.webUrl}/dashboard/vps/${encodeURIComponent(params.vpsId)}`,
      },
      footerCategory: 'Cloud Server Provisioning Notification',
    });

    return this.send({
      to: params.to,
      subject: `Your Database Orbit server "${params.label}" is ready (${params.mainIp})`,
      channel: 'notifications',
      ...rendered,
    });
  }

  async sendAdminVpsAlertEmail(params: {
    kind: 'ORDER' | 'FAILED';
    organizationName: string;
    clientEmail: string;
    vpsId: string;
    label: string;
    planName: string;
    osName: string;
    regionName: string;
    priceCents: number;
    errorMessage?: string;
  }): Promise<SendEmailResult> {
    const recipients = this.appConfig.config.email.adminNotificationEmails;
    if (recipients.length === 0) {
      return {
        sent: false,
        configured: this.isConfigured,
        provider: 'none',
        recipient: '',
        message: 'No admin notification emails configured.',
      };
    }
    const isFailed = params.kind === 'FAILED';
    const price = `$${(params.priceCents / 100).toFixed(2)} USD/mo`;
    const rendered = this.renderExecutiveEmail({
      preheader: isFailed
        ? `VPS provisioning failed for ${params.organizationName} (${params.label})`
        : `New paid VPS order from ${params.organizationName}: ${params.planName} (${price})`,
      heading: isFailed ? `VPS Provisioning Failed: ${params.label}` : `New Paid VPS Order: ${params.planName}`,
      intro: isFailed
        ? `A paid VPS order for ${params.organizationName} failed during upstream provisioning. Open Admin → VPS Servers to inspect the error and click Retry Provision or issue a refund.`
        : `${params.organizationName} (${params.clientEmail}) just paid ${price} for a ${params.osName} server (${params.regionName}). Automated provisioning has started.`,
      badge: { label: isFailed ? 'Provision Failed' : 'New VPS Sale', tone: isFailed ? 'red' : 'green' },
      rows: [
        { label: 'Organization', value: params.organizationName },
        { label: 'Client Email', value: params.clientEmail },
        { label: 'Server Label', value: params.label },
        { label: 'Plan & Rate', value: `${params.planName} · ${price}` },
        { label: 'OS & Region', value: `${params.osName} · ${params.regionName}` },
        { label: 'VPS ID', value: params.vpsId, monospace: true },
      ],
      ...(isFailed && params.errorMessage
        ? { callout: { title: 'Provider Error', body: params.errorMessage, tone: 'danger' as const } }
        : {}),
      cta: {
        label: 'Open Admin VPS Operations',
        url: `${this.webUrl}/admin/vps`,
      },
      footerCategory: 'Admin Operations Alert',
    });

    return this.send({
      to: recipients,
      subject: isFailed
        ? `[ACTION REQUIRED] VPS Provisioning Failed — ${params.organizationName}`
        : `New VPS Order (${price}) — ${params.organizationName}`,
      channel: 'notifications',
      ...rendered,
    });
  }

  async sendNotificationEmail(params: {
    to: string | string[];
    type: string;
    title: string;
    body?: string;
    organizationName?: string;
  }): Promise<SendEmailResult> {
    const isFailure = /fail|error|past_due|unpaid|suspend/i.test(params.type);
    const isBilling = params.type.startsWith('billing.');
    const isProvisioning = params.type.startsWith('provisioning.');

    const badge: EmailBadge = isFailure
      ? { label: 'Action Required', tone: 'red' }
      : isBilling
        ? { label: 'Billing', tone: 'blue' }
        : isProvisioning
          ? { label: 'Infrastructure', tone: 'blue' }
          : { label: 'Notification', tone: 'slate' };

    const cta = isBilling
      ? { label: 'Open Billing & Payment Settings', url: `${this.webUrl}/dashboard/payment-settings` }
      : isProvisioning
        ? { label: 'View Deployments in Console', url: `${this.webUrl}/dashboard/databases` }
        : { label: 'Open Database Orbit Console', url: `${this.webUrl}/dashboard` };

    const rendered = this.renderExecutiveEmail({
      preheader: params.body || params.title,
      heading: params.title,
      intro:
        params.body ||
        `There is a new operational update in your Database Orbit workspace${params.organizationName ? ` (${params.organizationName})` : ''}.`,
      badge,
      ...(params.organizationName
        ? { rows: [{ label: 'Workspace', value: params.organizationName }] }
        : {}),
      cta,
      footerCategory: isBilling ? 'Billing Notification' : 'Platform Operations Notification',
    });

    return this.send({
      to: params.to,
      subject: `Database Orbit — ${params.title}`,
      channel: isBilling ? 'billing' : 'notifications',
      ...rendered,
    });
  }
}
