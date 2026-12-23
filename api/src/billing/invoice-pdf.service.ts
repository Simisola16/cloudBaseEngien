import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';

export interface InvoicePdfLineItem {
  description: string;
  subtext?: string;
  period?: string;
  quantity: number;
  unitPriceCents: number;
  amountCents: number;
}

export interface InvoicePdfData {
  invoiceId: string;
  invoiceNumber: string;
  status: string;
  currency: string;
  issuedAt: Date;
  paidAt: Date | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  amountDueCents: number;
  amountPaidCents: number;
  organization: {
    id: string;
    name: string;
    slug: string;
    billingEmail: string | null;
  };
  billingContact?: {
    name?: string | null;
    email?: string | null;
  };
  planName?: string | null;
  billingInterval?: string | null;
  paymentReference?: string | null;
  paymentMethodLabel?: string | null;
  lineItems: InvoicePdfLineItem[];
}

function formatUsd(cents: number): string {
  const neg = cents < 0;
  const abs = Math.abs(cents) / 100;
  return `${neg ? '-' : ''}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDate(d: Date | null | undefined): string {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    timeZone: 'UTC',
  });
}

@Injectable()
export class InvoicePdfService {
  /**
   * Renders an executive-grade, vector-branded CloudBase Invoice PDF as a Buffer.
   * Uses pure vector graphics for the CloudBase cloud+database mark so it prints razor-sharp at any DPI.
   */
  async generateInvoicePdf(data: InvoicePdfData): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        size: 'LETTER',
        margin: 0,
        info: {
          Title: `Database Orbit Invoice ${data.invoiceNumber}`,
          Author: 'Database Orbit Billing',
          Subject: `Invoice ${data.invoiceNumber} for ${data.organization.name}`,
          Creator: 'Database Orbit Control Plane',
        },
      });

      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageWidth = 612;
      const marginX = 48;
      const contentWidth = pageWidth - marginX * 2;

      // ─────────────────── 1. Executive Dark Navy Header ───────────────────
      doc.rect(0, 0, pageWidth, 114).fill('#08111F');
      doc.rect(0, 114, pageWidth, 3).fill('#3978F6');

      // Custom Database Orbit Vector Emblem (orbital ring + stacked DB cylinders)
      doc.save();
      doc.roundedRect(marginX, 28, 42, 42, 9).fill('#101D30').lineWidth(1.2).stroke('#3978F6');
      // Tilted orbital ring
      doc.save();
      doc.translate(marginX + 21, 49).rotate(-22);
      doc.ellipse(0, 0, 15.5, 6.2).lineWidth(1.3).stroke('#55A6FF');
      doc.restore();
      // Database stacked tiers inside emblem
      doc.ellipse(marginX + 21, 42, 7.2, 2.5).fill('#3978F6');
      doc.roundedRect(marginX + 13.8, 45.5, 14.4, 3.4, 1.5).fill('#55A6FF');
      doc.roundedRect(marginX + 13.8, 50.8, 14.4, 3.4, 1.5).fill('#93C5FD');
      // Orbiting satellite node
      doc.circle(marginX + 34.5, 42.5, 2).fill('#FFFFFF');
      doc.restore();

      // Wordmark & tagline
      doc
        .fillColor('#FFFFFF')
        .font('Helvetica-Bold')
        .fontSize(20)
        .text('Database Orbit', marginX + 54, 31, { lineBreak: false });
      doc
        .fillColor('#A8B3C5')
        .font('Helvetica')
        .fontSize(8)
        .text('MANAGED CLOUD DATABASE & BACKEND INFRASTRUCTURE', marginX + 54, 56, {
          characterSpacing: 0.7,
          lineBreak: false,
        });

      // Right-aligned INVOICE header + Invoice # + Status Pill
      doc
        .fillColor('#FFFFFF')
        .font('Helvetica-Bold')
        .fontSize(22)
        .text('INVOICE', marginX, 26, { width: contentWidth, align: 'right' });

      doc
        .fillColor('#A8B3C5')
        .font('Courier-Bold')
        .fontSize(10)
        .text(`#${data.invoiceNumber}`, marginX, 53, { width: contentWidth, align: 'right' });

      const statusUpper = data.status.toUpperCase();
      const statusColors: Record<string, { bg: string; text: string }> = {
        PAID: { bg: '#065F46', text: '#6EE7B7' },
        OPEN: { bg: '#1E3A8A', text: '#93C5FD' },
        DRAFT: { bg: '#334155', text: '#CBD5E1' },
        VOID: { bg: '#334155', text: '#94A3B8' },
        UNCOLLECTIBLE: { bg: '#7F1D1D', text: '#FCA5A5' },
      };
      const pillStyle = statusColors[statusUpper] ?? statusColors.OPEN;
      const pillWidth = Math.max(58, statusUpper.length * 7.5 + 20);
      const pillX = pageWidth - marginX - pillWidth;
      doc.roundedRect(pillX, 74, pillWidth, 20, 4).fill(pillStyle.bg);
      doc
        .fillColor(pillStyle.text)
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .text(statusUpper, pillX, 80, { width: pillWidth, align: 'center', lineBreak: false });

      // ─────────────────── 2. Bill From / Bill To & Metadata ───────────────────
      let y = 140;

      // Left column: Bill To
      doc
        .fillColor('#64748B')
        .font('Helvetica-Bold')
        .fontSize(8)
        .text('BILL TO', marginX, y, { characterSpacing: 0.8 });

      doc
        .fillColor('#0F172A')
        .font('Helvetica-Bold')
        .fontSize(12)
        .text(data.organization.name, marginX, y + 14, { width: 245 });

      let leftY = y + 32;
      const contactLine = [data.billingContact?.name, data.organization.billingEmail || data.billingContact?.email]
        .filter(Boolean)
        .join(' · ');
      if (contactLine) {
        doc.fillColor('#475569').font('Helvetica').fontSize(9.5).text(contactLine, marginX, leftY, { width: 245 });
        leftY += 15;
      }
      doc
        .fillColor('#64748B')
        .font('Courier')
        .fontSize(8.5)
        .text(`Workspace ID: ${data.organization.slug || data.organization.id}`, marginX, leftY, { width: 245 });

      // Bill From underneath
      const fromY = leftY + 24;
      doc
        .fillColor('#64748B')
        .font('Helvetica-Bold')
        .fontSize(8)
        .text('ISSUED BY', marginX, fromY, { characterSpacing: 0.8 });
      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(9.5).text('Database Orbit Infrastructure', marginX, fromY + 13);
      doc
        .fillColor('#475569')
        .font('Helvetica')
        .fontSize(8.5)
        .text('Cloud Database & Backend Platform · billing@databaseorbit.com', marginX, fromY + 27);

      // Right column: Metadata Card
      const metaX = 330;
      const metaW = pageWidth - marginX - metaX;
      doc.roundedRect(metaX, y - 4, metaW, 114, 6).fill('#F8FAFC').lineWidth(0.75).stroke('#E2E8F0');

      const periodStr =
        data.periodStart && data.periodEnd
          ? `${formatDate(data.periodStart)} – ${formatDate(data.periodEnd)}`
          : formatDate(data.issuedAt);

      const metaRows: Array<[string, string]> = [
        ['Invoice Number', data.invoiceNumber],
        ['Issue Date', formatDate(data.issuedAt)],
        ['Payment Date', data.paidAt ? formatDate(data.paidAt) : 'Due on Receipt'],
        ['Billing Period', periodStr],
        ['Currency', `${data.currency.toUpperCase()} ($)`],
      ];

      let my = y + 8;
      for (const [k, v] of metaRows) {
        doc.fillColor('#64748B').font('Helvetica').fontSize(8.5).text(k, metaX + 12, my, { width: 92, lineBreak: false });
        doc
          .fillColor('#0F172A')
          .font('Helvetica-Bold')
          .fontSize(8.5)
          .text(v, metaX + 104, my, { width: metaW - 116, align: 'right', lineBreak: false });
        my += 19;
      }

      // ─────────────────── 3. Line Items Table ───────────────────
      y = 282;

      // Table Header
      doc.roundedRect(marginX, y, contentWidth, 26, 4).fill('#0F172A');
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8);
      doc.text('DESCRIPTION', marginX + 12, y + 9, { width: 225, characterSpacing: 0.6 });
      doc.text('PERIOD', marginX + 240, y + 9, { width: 105, characterSpacing: 0.6 });
      doc.text('QTY', marginX + 350, y + 9, { width: 32, align: 'right', characterSpacing: 0.6 });
      doc.text('UNIT PRICE', marginX + 388, y + 9, { width: 62, align: 'right', characterSpacing: 0.6 });
      doc.text('AMOUNT', marginX + 454, y + 9, { width: 52, align: 'right', characterSpacing: 0.6 });

      y += 28;
      const items: InvoicePdfLineItem[] =
        data.lineItems.length > 0
          ? data.lineItems
          : [
              {
                description: `Database Orbit ${data.planName || 'Managed Infrastructure'} Subscription`,
                subtext: `${data.billingInterval === 'ANNUAL' ? 'Annual' : 'Monthly'} retail infrastructure plan (USD)`,
                period: periodStr,
                quantity: 1,
                unitPriceCents: data.amountDueCents,
                amountCents: data.amountDueCents,
              },
            ];

      items.forEach((item, idx) => {
        const rowH = item.subtext ? 46 : 32;
        if (idx % 2 === 1) {
          doc.rect(marginX, y, contentWidth, rowH).fill('#F8FAFC');
        }
        doc
          .fillColor('#0F172A')
          .font('Helvetica-Bold')
          .fontSize(9.5)
          .text(item.description, marginX + 12, y + 9, { width: 222 });
        if (item.subtext) {
          doc
            .fillColor('#64748B')
            .font('Helvetica')
            .fontSize(8)
            .text(item.subtext, marginX + 12, y + 23, { width: 222 });
        }
        doc
          .fillColor('#475569')
          .font('Helvetica')
          .fontSize(8.5)
          .text(item.period || periodStr, marginX + 240, y + 11, { width: 105 });
        doc
          .fillColor('#0F172A')
          .font('Helvetica')
          .fontSize(9)
          .text(String(item.quantity), marginX + 350, y + 11, { width: 32, align: 'right' });
        doc
          .fillColor('#0F172A')
          .font('Helvetica')
          .fontSize(9)
          .text(formatUsd(item.unitPriceCents), marginX + 388, y + 11, { width: 62, align: 'right' });
        doc
          .fillColor('#0F172A')
          .font('Helvetica-Bold')
          .fontSize(9.5)
          .text(formatUsd(item.amountCents), marginX + 454, y + 11, { width: 52, align: 'right' });

        y += rowH;
        doc.moveTo(marginX, y).lineTo(marginX + contentWidth, y).lineWidth(0.5).stroke('#E2E8F0');
      });

      // ─────────────────── 4. Payment Confirmation & Totals Summary ───────────────────
      y += 24;

      // Left Box: Payment Summary / Verification
      const boxW = 248;
      doc.roundedRect(marginX, y, boxW, 118, 6).fill('#F8FAFC').lineWidth(0.75).stroke('#E2E8F0');
      doc
        .fillColor('#0F172A')
        .font('Helvetica-Bold')
        .fontSize(9)
        .text('PAYMENT & VERIFICATION DETAILS', marginX + 14, y + 12, { characterSpacing: 0.5 });

      const cleanRef = data.paymentReference
        ? data.paymentReference.replace(/^(pp_sale_|flw_tx_|pi_)/, '').slice(0, 28)
        : data.invoiceId.slice(0, 24);

      const payDetails: Array<[string, string]> = [
        ['Payment Method', data.paymentMethodLabel || 'Encrypted Card (USD)'],
        ['Status', statusUpper === 'PAID' ? 'Paid in Full' : statusUpper],
        ['Receipt Ref', cleanRef],
        ['Settled (UTC)', data.paidAt ? new Date(data.paidAt).toISOString().replace('T', ' ').slice(0, 19) : 'Pending'],
      ];

      let py = y + 32;
      for (const [label, value] of payDetails) {
        doc.fillColor('#64748B').font('Helvetica').fontSize(8.5).text(label, marginX + 14, py, { width: 85 });
        doc
          .fillColor('#0F172A')
          .font('Courier')
          .fontSize(8.2)
          .text(value, marginX + 102, py, { width: boxW - 116, align: 'right', ellipsis: true });
        py += 19;
      }

      // Right Box: Totals Breakdown
      const totX = 330;
      const totW = pageWidth - marginX - totX;
      const subtotalCents = items.reduce((sum, i) => sum + i.amountCents, 0);
      const balanceDueCents = Math.max(0, data.amountDueCents - data.amountPaidCents);

      let ty = y + 4;
      const drawTotalRow = (label: string, val: string, bold = false, color = '#0F172A') => {
        doc
          .fillColor(bold ? '#0F172A' : '#475569')
          .font(bold ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(bold ? 10 : 9)
          .text(label, totX, ty, { width: 130 });
        doc
          .fillColor(color)
          .font(bold ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(bold ? 10 : 9)
          .text(val, totX + 130, ty, { width: totW - 130, align: 'right' });
        ty += 21;
      };

      drawTotalRow('Subtotal', formatUsd(subtotalCents));
      drawTotalRow('Tax (0%)', '$0.00');
      doc.moveTo(totX, ty - 4).lineTo(totX + totW, ty - 4).lineWidth(0.5).stroke('#CBD5E1');
      ty += 4;
      drawTotalRow('Total (USD)', formatUsd(data.amountDueCents), true);
      if (data.amountPaidCents > 0) {
        drawTotalRow('Amount Paid', `-${formatUsd(data.amountPaidCents)}`, false, '#059669');
      }

      // Highlighted Balance Due pill
      doc.roundedRect(totX, ty + 2, totW, 30, 5).fill('#08111F');
      doc
        .fillColor('#A8B3C5')
        .font('Helvetica-Bold')
        .fontSize(9)
        .text('BALANCE DUE', totX + 12, ty + 12, { width: 100, characterSpacing: 0.6 });
      doc
        .fillColor('#FFFFFF')
        .font('Helvetica-Bold')
        .fontSize(12)
        .text(`${formatUsd(balanceDueCents)} USD`, totX + 110, ty + 10, { width: totW - 122, align: 'right' });

      // ─────────────────── 5. Terms & Enterprise Footer ───────────────────
      const noteY = 640;
      doc.roundedRect(marginX, noteY, contentWidth, 48, 5).fill('#F8FAFC').lineWidth(0.5).stroke('#E2E8F0');
      doc
        .fillColor('#0F172A')
        .font('Helvetica-Bold')
        .fontSize(8)
        .text('BILLING & SECURITY NOTICE', marginX + 12, noteY + 9, { characterSpacing: 0.5 });
      doc
        .fillColor('#475569')
        .font('Helvetica')
        .fontSize(8)
        .text(
          'This invoice is an official receipt generated by the Database Orbit Control Plane billing ledger. All amounts are in USD. Questions? Open a Billing ticket inside your Database Orbit Console or contact billing@databaseorbit.com.',
          marginX + 12,
          noteY + 22,
          { width: contentWidth - 24, lineGap: 2 },
        );

      const footerY = 724;
      doc.moveTo(marginX, footerY).lineTo(marginX + contentWidth, footerY).lineWidth(0.75).stroke('#CBD5E1');
      doc
        .fillColor('#64748B')
        .font('Helvetica')
        .fontSize(8)
        .text('Database Orbit (databaseorbit.com) · Unified Multi-Provider Cloud Database Infrastructure', marginX, footerY + 12);
      doc
        .fillColor('#64748B')
        .font('Helvetica')
        .fontSize(8)
        .text('Page 1 of 1', marginX, footerY + 12, { width: contentWidth, align: 'right' });

      doc.end();
    });
  }
}
