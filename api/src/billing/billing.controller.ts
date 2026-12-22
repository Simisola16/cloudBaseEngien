import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { buildPaginationMeta, normalizePagination } from '@cloudbase/shared';
import { summarizeLedger, type FlutterwaveWebhookPayload, type PayPalBillingInterval, type PayPalWebhookPayload } from '@cloudbase/billing';
import { CurrentAuth, Public, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { paginated } from '../common/envelope';
import { BillingService } from './billing.service';
import { AutoBillingService } from './auto-billing.service';

function normalizeInterval(raw?: string): PayPalBillingInterval {
  if (raw === 'DAILY' || raw === 'WEEKLY' || raw === 'ANNUAL' || raw === 'MONTHLY') return raw;
  return 'MONTHLY';
}

@ApiTags('Billing')
@Controller('billing')
export class BillingController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billingService: BillingService,
    private readonly autoBillingService: AutoBillingService,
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
  @Get('payment-settings')
  @RequireOrg()
  @RequirePermissions('billing:read')
  async getPaymentSettings(@CurrentAuth() auth: AuthContext) {
    return this.billingService.getPaymentSettings(auth.organizationId!);
  }

  @ApiBearerAuth()
  @Patch('payment-settings')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async updatePaymentSettings(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { autoPayEnabled?: boolean; billingEmail?: string },
  ) {
    return this.billingService.updatePaymentSettings(auth.organizationId!, auth.userId, body ?? {});
  }

  @ApiBearerAuth()
  @Post('payment-methods/init')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async initAddPaymentMethod(
    @CurrentAuth() auth: AuthContext,
    @Body() body?: { forButtons?: boolean },
  ) {
    return this.billingService.initAddPaymentMethod(auth.organizationId!, auth.userId, {
      forButtons: Boolean(body?.forButtons),
    });
  }

  @ApiBearerAuth()
  @Post('payment-methods/confirm')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async confirmAddPaymentMethod(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { mode: 'VAULT_V3' | 'AUTH_VOID'; setupTokenId?: string; orderId?: string; setAsDefault?: boolean },
  ) {
    return this.billingService.confirmAddPaymentMethod(auth.organizationId!, auth.userId, body);
  }

  @ApiBearerAuth()
  @Patch('payment-methods/:id/default')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async setDefaultPaymentMethod(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.billingService.setDefaultPaymentMethod(auth.organizationId!, auth.userId, id);
  }

  @ApiBearerAuth()
  @Delete('payment-methods/:id')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async removePaymentMethod(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.billingService.removePaymentMethod(auth.organizationId!, auth.userId, id);
  }

  @ApiBearerAuth()
  @Post('charge-saved-card')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async chargeSavedCard(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { planCode: string; interval?: string; paymentMethodId?: string },
  ) {
    return this.billingService.chargeWithSavedCard({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      planCode: body?.planCode,
      interval: normalizeInterval(body?.interval),
      paymentMethodId: body?.paymentMethodId,
    });
  }

  @ApiBearerAuth()
  @Post('subscriptions/sync')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async syncRenewals(@CurrentAuth() auth: AuthContext) {
    return this.autoBillingService.runRenewalCycle(auth.organizationId!);
  }

  @ApiBearerAuth()
  @Post('paypal/orders')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createPayPalOrder(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { planCode: string; interval?: string },
    @Req() req: AuthedRequest,
  ) {
    return this.billingService.createPayPalOrder({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      planCode: body?.planCode,
      interval: normalizeInterval(body?.interval),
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
    return this.billingService.captureAndApplyPayPalOrder(auth.organizationId!, orderId, auth.userId);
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
