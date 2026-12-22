import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { buildPaginationMeta, normalizePagination } from '@cloudbase/shared';
import { summarizeLedger, type FlutterwaveWebhookPayload, type PayPalWebhookPayload } from '@cloudbase/billing';
import { CurrentAuth, Public, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { paginated } from '../common/envelope';
import { BillingService } from './billing.service';

@ApiTags('Billing')
@Controller('billing')
export class BillingController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billingService: BillingService,
  ) {}

  @ApiBearerAuth()
  @Get('invoices')
  @RequireOrg()
  @RequirePermissions('billing:read')
  async listInvoices(@CurrentAuth() auth: AuthContext, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where = { organizationId: auth.organizationId! };
    const [rows, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        include: {
          organization: { select: { id: true, name: true, slug: true, owner: { select: { name: true, email: true } } } },
          subscription: { include: { plan: { select: { code: true, name: true, entitlements: true } } } },
          payments: { select: { id: true, status: true, externalTransactionId: true, txRef: true, paidAt: true }, orderBy: { createdAt: 'desc' }, take: 1 },
        },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.take,
      }),
      this.prisma.invoice.count({ where }),
    ]);
    return paginated(rows, buildPaginationMeta(p.page, p.pageSize, total));
  }

  @ApiBearerAuth()
  @Get('invoices/:id')
  @RequireOrg()
  @RequirePermissions('billing:read')
  async getInvoice(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.billingService.getInvoiceDetail(id, auth.organizationId!);
  }

  @ApiBearerAuth()
  @Get('invoices/:id/pdf')
  @RequireOrg()
  @RequirePermissions('billing:read')
  async downloadInvoicePdf(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Query('inline') inline: string | undefined,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.billingService.renderInvoicePdf(id, auth.organizationId!);
    const disposition = inline === '1' || inline === 'true' ? 'inline' : 'attachment';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  }

  @ApiBearerAuth()
  @Post('invoices/:id/email')
  @RequireOrg()
  @RequirePermissions('billing:read')
  @HttpCode(HttpStatus.OK)
  async emailInvoice(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { email?: string },
  ) {
    return this.billingService.sendInvoiceByEmail(id, {
      organizationId: auth.organizationId!,
      toEmail: body?.email || auth.email,
      actorId: auth.userId,
    });
  }

  @ApiBearerAuth()
  @Get('payments')
  @RequireOrg()
  @RequirePermissions('billing:read')
  async listPayments(@CurrentAuth() auth: AuthContext, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where = { organizationId: auth.organizationId! };
    const [rows, total] = await Promise.all([
      this.prisma.payment.findMany({ where, orderBy: { createdAt: 'desc' }, skip: p.skip, take: p.take }),
      this.prisma.payment.count({ where }),
    ]);
    return paginated(rows, buildPaginationMeta(p.page, p.pageSize, total));
  }

  @ApiBearerAuth()
  @Get('ledger')
  @RequireOrg()
  @RequirePermissions('billing:read')
  async listLedger(@CurrentAuth() auth: AuthContext, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where = { organizationId: auth.organizationId!, type: { not: 'PROVIDER_COST' as const } };
    const [rows, total, all] = await Promise.all([
      this.prisma.billingLedgerEntry.findMany({ where, orderBy: { createdAt: 'desc' }, skip: p.skip, take: p.take }),
      this.prisma.billingLedgerEntry.count({ where }),
      this.prisma.billingLedgerEntry.findMany({ where }),
    ]);
    return paginated({ entries: rows, summary: summarizeLedger(all) }, buildPaginationMeta(p.page, p.pageSize, total));
  }

  @ApiBearerAuth()
  @Post('paypal/orders')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createPayPalOrder(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { planCode: string; interval?: 'MONTHLY' | 'ANNUAL' },
    @Req() req: AuthedRequest,
  ) {
    return this.billingService.createPayPalOrder({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      planCode: body?.planCode,
      interval: body?.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY',
      ipAddress: req.ip,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Post('paypal/orders/:orderId/capture')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async capturePayPalOrder(
    @CurrentAuth() auth: AuthContext,
    @Param('orderId') orderId: string,
  ) {
    return this.billingService.captureAndApplyPayPalOrder(auth.organizationId!, orderId);
  }

  @ApiBearerAuth()
  @Post('paypal/verify')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async verifyPayPalSubscription(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { subscriptionId: string },
  ) {
    return this.billingService.verifyAndApplyPayPalSubscription(
      auth.organizationId!,
      body?.subscriptionId,
    );
  }

  @Public()
  @Post('webhooks/paypal')
  @HttpCode(HttpStatus.OK)
  async paypalWebhook(
    @Body() body: PayPalWebhookPayload,
    @Headers('paypal-auth-algo') authAlgo?: string,
    @Headers('paypal-cert-url') certUrl?: string,
    @Headers('paypal-transmission-id') transmissionId?: string,
    @Headers('paypal-transmission-sig') transmissionSig?: string,
    @Headers('paypal-transmission-time') transmissionTime?: string,
  ) {
    return this.billingService.processPayPalWebhook(body ?? {}, {
      authAlgo,
      certUrl,
      transmissionId,
      transmissionSig,
      transmissionTime,
    });
  }

  @ApiBearerAuth()
  @Post('flutterwave/verify')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async verifyFlutterwaveTransaction(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { transactionId: string; txRef?: string },
  ) {
    return this.billingService.verifyAndApplyFlutterwaveTransaction(
      auth.organizationId!,
      body?.transactionId,
      body?.txRef,
    );
  }

  @Public()
  @Post('webhooks/flutterwave')
  @HttpCode(HttpStatus.OK)
  async flutterwaveWebhook(
    @Body() body: FlutterwaveWebhookPayload,
    @Headers('verif-hash') verifHash?: string,
  ) {
    return this.billingService.processFlutterwaveWebhook(body ?? {}, verifHash);
  }

  @Public()
  @Post('webhooks/stripe')
  @HttpCode(HttpStatus.OK)
  async stripeWebhook(@Req() req: AuthedRequest, @Headers('stripe-signature') signature?: string) {
    const raw = req.rawBody ?? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    return this.billingService.processStripeWebhook(raw, signature);
  }
}
