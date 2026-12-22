import { Injectable } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { AppConfigService } from '../common/config.service';
import { logger } from '../telemetry';

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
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

@Injectable()
export class EmailService {
  constructor(private readonly appConfig: AppConfigService) {}

  get isConfigured(): boolean {
    const email = this.appConfig.config.email;
    return Boolean(email.apiKey || (email.smtp?.host && email.smtp?.user && email.smtp?.pass));
  }

  async send(input: SendEmailInput): Promise<SendEmailResult> {
    const emailCfg = this.appConfig.config.email;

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
            from: emailCfg.from,
            to: [input.to],
            subject: input.subject,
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
          logger.warn({ status: res.status, to: input.to, err: json.message }, 'Resend email delivery failed');
          return {
            sent: false,
            configured: true,
            provider: 'resend',
            recipient: input.to,
            message: json.message || `Email provider returned HTTP ${res.status}`,
          };
        }
        return {
          sent: true,
          configured: true,
          provider: 'resend',
          recipient: input.to,
          messageId: json.id,
          message: `Invoice email delivered to ${input.to}.`,
        };
      } catch (err) {
        logger.warn({ to: input.to, err: (err as Error).message }, 'Resend email request error');
        return {
          sent: false,
          configured: true,
          provider: 'resend',
          recipient: input.to,
          message: (err as Error).message,
        };
      }
    }

    // 2. Fallback to standard SMTP (Gmail App Password, Brevo, Zoho, Amazon SES, Postmark, Mailgun)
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
          from: emailCfg.from,
          to: input.to,
          subject: input.subject,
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
          recipient: input.to,
          messageId: info.messageId,
          message: `Invoice email delivered to ${input.to}.`,
        };
      } catch (err) {
        logger.warn({ to: input.to, err: (err as Error).message }, 'SMTP email delivery failed');
        return {
          sent: false,
          configured: true,
          provider: 'smtp',
          recipient: input.to,
          message: (err as Error).message,
        };
      }
    }

    // 3. Honest unconfigured reporting — never fakes email delivery
    return {
      sent: false,
      configured: false,
      provider: 'none',
      recipient: input.to,
      message: 'Email delivery is awaiting EMAIL_PROVIDER_API_KEY (Resend) or SMTP credentials on the server. Your PDF invoice is ready to download directly.',
    };
  }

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
    const text = [
      `Database Orbit Invoice #${params.invoiceNumber}`,
      `Organization: ${params.organizationName}`,
      `Plan: ${params.planName}`,
      `Billing Period: ${params.periodLabel}`,
      `Amount Paid: ${params.amountPaidFormatted} USD`,
      `Status: ${params.status}`,
      `Issued: ${params.issuedDate}`,
      '',
      `Your official PDF invoice is attached to this email. You can also view and download all invoices anytime at: ${params.invoicesUrl}`,
      '',
      '— Database Orbit Billing Team',
    ].join('\n');

    const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:0;background-color:#F7F9FC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Inter,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:10px;overflow:hidden;">
          <tr>
            <td style="background:#08111F;padding:28px 32px;border-bottom:3px solid #3978F6;">
              <table width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <div style="font-size:20px;font-weight:700;color:#FFFFFF;letter-spacing:-0.02em;">Database Orbit</div>
                    <div style="font-size:11px;color:#A8B3C5;margin-top:4px;letter-spacing:0.06em;text-transform:uppercase;">Managed Cloud Database Infrastructure</div>
                  </td>
                  <td align="right" style="vertical-align:top;">
                    <span style="display:inline-block;background:#065F46;color:#6EE7B7;font-size:11px;font-weight:700;padding:4px 10px;border-radius:4px;letter-spacing:0.05em;">${params.status}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;">
              <h1 style="margin:0 0 8px;font-size:20px;font-weight:600;color:#0F172A;">Invoice #${params.invoiceNumber}</h1>
              <p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:#475569;">
                Thank you for building on Database Orbit. Your official PDF receipt for <strong>${params.organizationName}</strong> is attached to this email.
              </p>
              <table width="100%" cellspacing="0" cellpadding="0" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:8px;margin-bottom:24px;">
                <tr>
                  <td style="padding:14px 18px;border-bottom:1px solid #E2E8F0;font-size:13px;color:#64748B;">Plan</td>
                  <td align="right" style="padding:14px 18px;border-bottom:1px solid #E2E8F0;font-size:13px;font-weight:600;color:#0F172A;">${params.planName}</td>
                </tr>
                <tr>
                  <td style="padding:14px 18px;border-bottom:1px solid #E2E8F0;font-size:13px;color:#64748B;">Billing Period</td>
                  <td align="right" style="padding:14px 18px;border-bottom:1px solid #E2E8F0;font-size:13px;color:#0F172A;">${params.periodLabel}</td>
                </tr>
                <tr>
                  <td style="padding:14px 18px;border-bottom:1px solid #E2E8F0;font-size:13px;color:#64748B;">Issued Date</td>
                  <td align="right" style="padding:14px 18px;border-bottom:1px solid #E2E8F0;font-size:13px;color:#0F172A;">${params.issuedDate}</td>
                </tr>
                <tr>
                  <td style="padding:16px 18px;font-size:14px;font-weight:700;color:#0F172A;">Total Paid (USD)</td>
                  <td align="right" style="padding:16px 18px;font-size:16px;font-weight:700;color:#3978F6;">${params.amountPaidFormatted} USD</td>
                </tr>
              </table>
              <table role="presentation" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="border-radius:6px;background:#3978F6;">
                    <a href="${params.invoicesUrl}" style="display:inline-block;padding:12px 22px;font-size:13px;font-weight:600;color:#FFFFFF;text-decoration:none;">View All Invoices in Console</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px;background:#F8FAFC;border-top:1px solid #E2E8F0;font-size:11px;color:#64748B;">
              Database Orbit Infrastructure · All charges are billed in USD. This is an automated billing notification.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    return { subject, html, text };
  }
}
