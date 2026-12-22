import { randomBytes } from 'crypto';
import { Body, Controller, Get, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  buildCloudbaseTxRef,
  calculateOverage,
  canDowngrade,
  classifyPlanChange,
  priceForInterval,
} from '@cloudbase/billing';
import { annualPriceCents, type OverageRates, type PlanEntitlements } from '@cloudbase/shared';
import { CurrentAuth, Public, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../common/errors';

@ApiTags('Plans & Subscriptions')
@Controller()
export class SubscriptionsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
  ) {}

  private serializePlan(p: {
    code: string;
    name: string;
    description: string | null;
    monthlyPriceCents: number | null;
    annualDiscountPercent: unknown;
    isCustomPricing: boolean;
    sortOrder: number;
    entitlements: unknown;
    overageRates: unknown;
  }) {
    const discount = Number(p.annualDiscountPercent ?? 0);
    return {
      code: p.code,
      name: p.name,
      description: p.description,
      monthlyPriceCents: p.monthlyPriceCents,
      annualPriceCents: p.monthlyPriceCents !== null ? annualPriceCents(p.monthlyPriceCents, discount) : null,
      annualDiscountPercent: discount,
      isCustomPricing: p.isCustomPricing,
      sortOrder: p.sortOrder,
      entitlements: p.entitlements,
      overageRates: p.overageRates,
    };
  }

  @Public()
  @Get('plans')
  async listPublicPlans() {
    const plans = await this.prisma.subscriptionPlan.findMany({
      where: { isActive: true, isPublic: true },
      orderBy: { sortOrder: 'asc' },
    });
    return plans.map((p) => this.serializePlan(p));
  }

  @ApiBearerAuth()
  @Get('billing/subscription')
  @RequireOrg()
  @RequirePermissions('billing:read')
  async getSubscription(@CurrentAuth() auth: AuthContext) {
    const orgId = auth.organizationId!;
    const [subscription, instanceCount, buckets, usageSummaries] = await Promise.all([
      this.prisma.subscription.findFirst({
        where: { organizationId: orgId },
        include: { plan: true },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.databaseInstance.count({
        where: { organizationId: orgId, deletedAt: null, status: { notIn: ['DELETED', 'FAILED'] } },
      }),
      this.prisma.storageBucket.findMany({ where: { organizationId: orgId, deletedAt: null } }),
      this.prisma.usageSummary.findMany({
        where: { organizationId: orgId, period: 'MONTHLY' },
        orderBy: { periodStart: 'desc' },
        take: 10,
      }),
    ]);

    const bucketGb = buckets.reduce((a, b) => a + Number(b.sizeBytes), 0) / 1024 ** 3;
    const dbStorageGb = Number(usageSummaries.find((u) => u.usageType === 'STORAGE_GB')?.quantity ?? 0);
    const transferGb = Number(usageSummaries.find((u) => u.usageType === 'DATA_TRANSFER_GB')?.quantity ?? 0);
    const usage = {
      instances: instanceCount,
      storageGb: Math.round((dbStorageGb + bucketGb) * 100) / 100,
      transferGb: Math.round(transferGb * 100) / 100,
    };

    const limits = subscription ? (subscription.plan.entitlements as unknown as PlanEntitlements) : null;
    const rates = subscription ? (subscription.plan.overageRates as unknown as OverageRates) : null;
    const overage = limits && rates ? calculateOverage(limits, rates, usage) : null;

    const provider = this.appConfig.config.paymentProvider;
    const billingConfigured =
      provider === 'paypal'
        ? this.appConfig.paypal.isConfigured
        : provider === 'flutterwave'
          ? this.appConfig.flutterwave.isConfigured
          : this.appConfig.stripe.isConfigured;
    const webhookConfigured =
      provider === 'paypal'
        ? this.appConfig.paypal.isWebhookConfigured
        : provider === 'flutterwave'
          ? this.appConfig.flutterwave.isWebhookConfigured
          : this.appConfig.config.flags.isStripeWebhookConfigured;

    return {
      paymentProvider: provider,
      paypalMode: provider === 'paypal' ? this.appConfig.paypal.mode : undefined,
      paypalClientId: provider === 'paypal' ? this.appConfig.paypal.clientIdValue : undefined,
      billingConfigured,
      webhookConfigured,
      subscription: subscription
        ? {
            id: subscription.id,
            status: subscription.status,
            interval: subscription.interval,
            paymentProvider: subscription.paymentProvider,
            plan: this.serializePlan(subscription.plan),
            currentPeriodStart: subscription.currentPeriodStart,
            currentPeriodEnd: subscription.currentPeriodEnd,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            customPriceCents: subscription.customPriceCents,
            pastDueSince: subscription.pastDueSince,
          }
        : null,
      usage,
      limits,
      overage: overage ? { estimatedCents: overage.totalCents, breakdown: overage } : { estimatedCents: 0, breakdown: null },
    };
  }

  @ApiBearerAuth()
  @Post('billing/checkout')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createCheckout(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { planCode: string; interval?: 'MONTHLY' | 'ANNUAL' },
    @Req() req: AuthedRequest,
  ) {
    const interval = body?.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: body?.planCode } });
    if (!plan || !plan.isActive) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }
    if (plan.isCustomPricing || plan.monthlyPriceCents === null) {
      throw new AppError('VALIDATION_FAILED', 'Enterprise plans require contacting sales.', HttpStatus.BAD_REQUEST);
    }

    const org = await this.prisma.organization.findUnique({ where: { id: auth.organizationId! } });
    if (!org) throw new AppError('NOT_FOUND', 'Organization not found.', HttpStatus.NOT_FOUND);

    const webUrl = this.appConfig.config.webPublicUrl;

    if (this.appConfig.config.paymentProvider === 'paypal') {
      const priced = priceForInterval(
        {
          monthlyPriceCents: plan.monthlyPriceCents,
          annualDiscountPercent: Number(plan.annualDiscountPercent),
          isCustomPricing: false,
        },
        interval,
      );
      const amountCents = priced.amountCents ?? plan.monthlyPriceCents;

      let paypalProductId = plan.paypalProductId;
      if (!paypalProductId) {
        paypalProductId = await this.appConfig.paypal.ensureProduct({
          name: 'CloudBase Cloud Database Infrastructure',
          description: 'Managed multi-provider cloud database and backend infrastructure subscriptions.',
        });
        await this.prisma.subscriptionPlan.update({
          where: { id: plan.id },
          data: { paypalProductId },
        });
      }

      let paypalPlanId = interval === 'ANNUAL' ? plan.paypalAnnualPlanId : plan.paypalMonthlyPlanId;
      if (!paypalPlanId) {
        const createdPlan = await this.appConfig.paypal.createBillingPlan({
          productId: paypalProductId,
          name: `CloudBase ${plan.name} (${interval === 'ANNUAL' ? 'Annual' : 'Monthly'} USD)`,
          description: plan.description ?? `CloudBase ${plan.name} plan billed in USD`,
          amountCents,
          interval,
        });
        paypalPlanId = createdPlan.id;
        await this.prisma.subscriptionPlan.update({
          where: { id: plan.id },
          data:
            interval === 'ANNUAL'
              ? { paypalAnnualPlanId: paypalPlanId }
              : { paypalMonthlyPlanId: paypalPlanId },
        });
      }

      const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
      const customId = buildCloudbaseTxRef(org.id, plan.code, interval, nonce);
      const checkout = await this.appConfig.paypal.createSubscriptionCheckout({
        planId: paypalPlanId,
        customId,
        customerEmail: auth.email,
        customerName: auth.name || org.name,
        brandName: 'CloudBase',
        returnUrl: `${webUrl}/dashboard/billing?provider=paypal&status=approved`,
        cancelUrl: `${webUrl}/dashboard/billing?provider=paypal&status=cancelled`,
      });

      await this.audit.log({
        actorId: auth.userId,
        organizationId: org.id,
        action: 'billing.checkout.created',
        resourceType: 'SubscriptionPlan',
        resourceId: plan.code,
        metadata: {
          provider: 'paypal',
          mode: this.appConfig.paypal.mode,
          interval,
          paypalSubscriptionId: checkout.id,
          amountCents,
        },
        ipAddress: req.ip,
        requestId: req.requestId,
      });

      return { url: checkout.url, subscriptionId: checkout.id, txRef: customId, provider: 'paypal', mode: this.appConfig.paypal.mode };
    }

    if (this.appConfig.config.paymentProvider === 'flutterwave') {
      const priced = priceForInterval(
        {
          monthlyPriceCents: plan.monthlyPriceCents,
          annualDiscountPercent: Number(plan.annualDiscountPercent),
          isCustomPricing: false,
        },
        interval,
      );
      const amountCents = priced.amountCents ?? plan.monthlyPriceCents;

      let flwPlanId = interval === 'ANNUAL' ? plan.flutterwaveAnnualPlanId : plan.flutterwaveMonthlyPlanId;
      if (!flwPlanId) {
        const createdPlan = await this.appConfig.flutterwave.createPaymentPlan({
          name: `Cloudbase ${plan.name} (${interval === 'ANNUAL' ? 'Annual' : 'Monthly'} USD)`,
          amountCents,
          interval,
        });
        flwPlanId = createdPlan.id;
        await this.prisma.subscriptionPlan.update({
          where: { id: plan.id },
          data:
            interval === 'ANNUAL'
              ? { flutterwaveAnnualPlanId: flwPlanId }
              : { flutterwaveMonthlyPlanId: flwPlanId },
        });
      }

      const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
      const txRef = buildCloudbaseTxRef(org.id, plan.code, interval, nonce);
      const logoUrl = webUrl.startsWith('https://') ? `${webUrl.replace(/\/$/, '')}/cloudbase-logo.png` : undefined;
      const checkout = await this.appConfig.flutterwave.createCheckoutLink({
        txRef,
        amountCents,
        customerEmail: auth.email,
        customerName: auth.name || org.name,
        organizationId: org.id,
        planCode: plan.code,
        planName: plan.name,
        interval,
        paymentPlanId: flwPlanId,
        redirectUrl: `${webUrl}/dashboard/billing?provider=flutterwave`,
        logoUrl,
      });

      await this.audit.log({
        actorId: auth.userId,
        organizationId: org.id,
        action: 'billing.checkout.created',
        resourceType: 'SubscriptionPlan',
        resourceId: plan.code,
        metadata: { provider: 'flutterwave', interval, txRef: checkout.txRef, amountCents },
        ipAddress: req.ip,
        requestId: req.requestId,
      });

      return { url: checkout.url, txRef: checkout.txRef, provider: 'flutterwave' };
    }

    let stripeCustomerId = org.stripeCustomerId;
    if (!stripeCustomerId) {
      stripeCustomerId = await this.appConfig.stripe.createCustomer({
        email: auth.email,
        name: org.name,
        organizationId: org.id,
      });
      await this.prisma.organization.update({ where: { id: org.id }, data: { stripeCustomerId } });
    }

    let priceId = interval === 'ANNUAL' ? plan.stripeAnnualPriceId : plan.stripeMonthlyPriceId;
    if (!priceId) {
      const price = priceForInterval(
        { monthlyPriceCents: plan.monthlyPriceCents, annualDiscountPercent: Number(plan.annualDiscountPercent), isCustomPricing: false },
        'ANNUAL',
      );
      const synced = await this.appConfig.stripe.ensurePlanPrices({
        planCode: plan.code,
        planName: plan.name,
        existingProductId: plan.stripeProductId,
        monthlyAmountCents: plan.monthlyPriceCents,
        annualAmountCents: price.amountCents ?? plan.monthlyPriceCents * 12,
      });
      await this.prisma.subscriptionPlan.update({
        where: { id: plan.id },
        data: {
          stripeProductId: synced.productId,
          stripeMonthlyPriceId: synced.monthlyPriceId,
          stripeAnnualPriceId: synced.annualPriceId,
        },
      });
      priceId = interval === 'ANNUAL' ? synced.annualPriceId : synced.monthlyPriceId;
    }

    const session = await this.appConfig.stripe.createCheckoutSession({
      customerId: stripeCustomerId,
      priceId,
      organizationId: org.id,
      planCode: plan.code,
      interval,
      successUrl: `${webUrl}/dashboard/billing?checkout=submitted`,
      cancelUrl: `${webUrl}/dashboard/billing?checkout=canceled`,
    });

    await this.audit.log({
      actorId: auth.userId,
      organizationId: org.id,
      action: 'billing.checkout.created',
      resourceType: 'SubscriptionPlan',
      resourceId: plan.code,
      metadata: { provider: 'stripe', interval, sessionId: session.id },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    return { url: session.url, sessionId: session.id, provider: 'stripe' };
  }

  @ApiBearerAuth()
  @Post('billing/portal')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createPortal(@CurrentAuth() auth: AuthContext) {
    if (this.appConfig.config.paymentProvider === 'paypal') {
      throw new AppError(
        'CAPABILITY_UNSUPPORTED',
        'Subscriptions are managed directly inside CloudBase Billing (plan switches, cancellations, and USD PDF invoices).',
        HttpStatus.CONFLICT,
      );
    }
    if (this.appConfig.config.paymentProvider === 'flutterwave') {
      throw new AppError(
        'CAPABILITY_UNSUPPORTED',
        'Flutterwave billing is managed directly inside Cloudbase Billing (plan upgrades, cancellations, and USD invoices).',
        HttpStatus.CONFLICT,
      );
    }
    const org = await this.prisma.organization.findUnique({ where: { id: auth.organizationId! } });
    if (!org?.stripeCustomerId) {
      throw new AppError('CONFLICT', 'No billing customer profile exists for this organization yet.', HttpStatus.CONFLICT);
    }
    return this.appConfig.stripe.createPortalSession(org.stripeCustomerId, `${this.appConfig.config.webPublicUrl}/dashboard/billing`);
  }

  @ApiBearerAuth()
  @Post('billing/change-plan')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async changePlan(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { planCode: string; interval?: 'MONTHLY' | 'ANNUAL' },
    @Req() req: AuthedRequest,
  ) {
    const current = await this.prisma.subscription.findFirst({
      where: { organizationId: auth.organizationId!, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
      include: { plan: true },
    });
    if (!current) {
      throw new AppError('CONFLICT', 'No active subscription found to modify. Start checkout first.', HttpStatus.CONFLICT);
    }
    const target = await this.prisma.subscriptionPlan.findUnique({ where: { code: body?.planCode } });
    if (!target || !target.isActive) {
      throw new AppError('NOT_FOUND', 'Target plan not found.', HttpStatus.NOT_FOUND);
    }
    const kind = classifyPlanChange(current.plan, target);
    if (kind === 'REQUIRES_CONTACT') {
      throw new AppError('VALIDATION_FAILED', 'Enterprise upgrades require contacting sales.', HttpStatus.BAD_REQUEST);
    }
    if (kind === 'DOWNGRADE') {
      const instances = await this.prisma.databaseInstance.count({
        where: { organizationId: auth.organizationId!, deletedAt: null, status: { notIn: ['DELETED', 'FAILED'] } },
      });
      const check = canDowngrade(target.entitlements as unknown as PlanEntitlements, { instances, storageGb: 0, transferGb: 0 });
      if (!check.allowed) {
        throw new AppError('PLAN_LIMIT_REACHED', check.reasons.join(' '), HttpStatus.CONFLICT);
      }
    }
    const interval = body?.interval ?? (current.interval as 'MONTHLY' | 'ANNUAL');

    if (this.appConfig.config.paymentProvider === 'paypal' || this.appConfig.config.paymentProvider === 'flutterwave') {
      const checkout = await this.createCheckout(auth, { planCode: target.code, interval }, req);
      return { kind, pending: true, requiresCheckout: true, url: checkout.url };
    }

    if (!current.stripeSubscriptionId) {
      throw new AppError('CONFLICT', 'No active Stripe subscription found to modify.', HttpStatus.CONFLICT);
    }
    const priceId = interval === 'ANNUAL' ? target.stripeAnnualPriceId : target.stripeMonthlyPriceId;
    if (!priceId) {
      throw new AppError('CONFLICT', 'Target plan price is not synced yet.', HttpStatus.CONFLICT);
    }
    await this.appConfig.stripe.changeSubscriptionPrice(current.stripeSubscriptionId, priceId, {
      organizationId: auth.organizationId!,
      planCode: target.code,
      interval,
    });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'billing.plan.change_requested',
      resourceType: 'Subscription',
      resourceId: current.id,
      metadata: { from: current.plan.code, to: target.code, kind, interval },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { kind, pending: true };
  }

  @ApiBearerAuth()
  @Post('billing/cancel')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async cancel(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { atPeriodEnd?: boolean },
    @Req() req: AuthedRequest,
  ) {
    const current = await this.prisma.subscription.findFirst({
      where: { organizationId: auth.organizationId!, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
    });
    if (!current) {
      throw new AppError('CONFLICT', 'No active subscription to cancel.', HttpStatus.CONFLICT);
    }
    const atPeriodEnd = body?.atPeriodEnd !== false;
    if (current.paymentProvider === 'PAYPAL' || this.appConfig.config.paymentProvider === 'paypal') {
      if (this.appConfig.paypal.isConfigured && current.externalSubscriptionId?.startsWith('pp_sub_')) {
        const ppSubId = current.externalSubscriptionId.replace(/^pp_sub_/, '');
        if (!ppSubId.startsWith('ord_') && !ppSubId.startsWith('sale_')) {
          await this.appConfig.paypal.cancelSubscription(ppSubId).catch(() => {});
        }
      }
    } else if (current.paymentProvider === 'FLUTTERWAVE' || this.appConfig.config.paymentProvider === 'flutterwave') {
      if (this.appConfig.flutterwave.isConfigured) {
        const flwSubId = await this.appConfig.flutterwave.findActiveSubscriptionByEmail(auth.email);
        if (flwSubId) {
          await this.appConfig.flutterwave.cancelSubscription(flwSubId);
        }
      }
    } else if (current.stripeSubscriptionId) {
      await this.appConfig.stripe.cancelSubscription(current.stripeSubscriptionId, { atPeriodEnd });
    }
    await this.prisma.subscription.update({
      where: { id: current.id },
      data: atPeriodEnd ? { cancelAtPeriodEnd: true } : { status: 'CANCELED', canceledAt: new Date() },
    });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'billing.subscription.canceled',
      resourceType: 'Subscription',
      resourceId: current.id,
      metadata: { atPeriodEnd, paymentProvider: current.paymentProvider },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { canceled: true, atPeriodEnd };
  }

  @ApiBearerAuth()
  @Post('billing/resume')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async resume(@CurrentAuth() auth: AuthContext) {
    const current = await this.prisma.subscription.findFirst({
      where: { organizationId: auth.organizationId!, cancelAtPeriodEnd: true },
    });
    if (!current) {
      throw new AppError('CONFLICT', 'No scheduled cancellation found.', HttpStatus.CONFLICT);
    }
    if (current.stripeSubscriptionId && this.appConfig.config.paymentProvider === 'stripe') {
      await this.appConfig.stripe.resumeSubscription(current.stripeSubscriptionId);
    }
    await this.prisma.subscription.update({ where: { id: current.id }, data: { cancelAtPeriodEnd: false } });
    return { resumed: true };
  }
}
