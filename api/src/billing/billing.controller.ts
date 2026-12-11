import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { buildPaginationMeta, normalizePagination } from '@cloudbase/shared';
import { summarizeLedger, type FlutterwaveWebhookPayload } from '@cloudbase/billing';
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
      this.prisma.invoice.findMany({ where, orderBy: { createdAt: 'desc' }, skip: p.skip, take: p.take }),
      this.prisma.invoice.count({ where }),
    ]);
    return paginated(rows, buildPaginationMeta(p.page, p.pageSize, total));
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
