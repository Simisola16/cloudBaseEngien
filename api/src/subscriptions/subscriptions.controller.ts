import { randomBytes } from 'crypto';
import { Body, Controller, Get, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  buildCloudbaseTxRef,
  calculateOverage,
  canDowngrade,
  classifyPlanChange,
  priceForInterval,
  type PayPalBillingInterval,
} from '@cloudbase/billing';
import { annualPriceCents, type OverageRates, type PlanEntitlements } from '@cloudbase/shared';
import { CurrentAuth, Public, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../common/errors';
import { EmailService } from '../notifications/email.service';

@ApiTags('Plans & Subscriptions')
@Controller()
export class SubscriptionsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
    private readonly emailService: EmailService,
  ) {}

  private serializePlan(p: {
    code: string;
    name: string;
    description: string | null;
    monthlyPriceCents: number | null;
    dailyPriceCents?: number | null;
    weeklyPriceCents?: number | null;
    annualDiscountPercent: unknown;
    isCustomPricing: boolean;
    isPublic?: boolean;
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
      dailyPriceCents: p.dailyPriceCents ?? null,
      weeklyPriceCents: p.weeklyPriceCents ?? null,
      annualPriceCents: p.monthlyPriceCents !== null ? annualPriceCents(p.monthlyPriceCents, discount) : null,
      annualDiscountPercent: discount,
      isCustomPricing: p.isCustomPricing,
      isPublic: p.isPublic ?? true,
      sortOrder: p.sortOrder,
      entitlements: p.entitlements,
      overageRates: p.overageRates,
    };
  }

  private normalizeInterval(raw?: string): PayPalBillingInterval {
    if (raw === 'DAILY' || raw === 'WEEKLY' || raw === 'ANNUAL' || raw === 'MONTHLY') return raw;
    return 'MONTHLY';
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
    const [org, subscription, instanceCount, buckets, usageSummaries, paymentMethods, testingPlans, assignedAudit] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: orgId },
        include: { owner: { select: { email: true } } },
      }),
      this.prisma.subscription.findFirst({
        where: { organizationId: orgId },
        include: { plan: true },
        orderBy: { updatedAt: 'desc' },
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
      this.prisma.paymentMethod.findMany({
        where: { organizationId: orgId, status: 'ACTIVE' },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      }),
      this.prisma.subscriptionPlan.findMany({
        where: {
          isActive: true,
          OR: [{ dailyPriceCents: { not: null } }, { weeklyPriceCents: { not: null } }],
        },
        orderBy: { sortOrder: 'asc' },
      }),
      this.prisma.auditLog.findFirst({
        where: { organizationId: orgId, action: 'admin.subscription.assigned' },
        orderBy: { createdAt: 'desc' },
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

    const defaultPm = paymentMethods.find((m) => m.isDefault) ?? paymentMethods[0] ?? null;

    return {
      paymentProvider: provider,
      paypalMode: provider === 'paypal' ? this.appConfig.paypal.mode : undefined,
      paypalClientId: provider === 'paypal' ? this.appConfig.paypal.clientIdValue : undefined,
      billingConfigured,
      webhookConfigured,
      autoPayEnabled: org?.autoPayEnabled ?? true,
      billingEmail: org?.billingEmail ?? org?.owner?.email ?? auth.email,
      paymentMethodsCount: paymentMethods.length,
      defaultPaymentMethod: defaultPm
        ? {
            id: defaultPm.id,
            brand: defaultPm.brand,
            last4: defaultPm.last4,
            expiryMonth: defaultPm.expiryMonth,
            expiryYear: defaultPm.expiryYear,
            cardholderName: defaultPm.cardholderName,
            autoChargeReady: defaultPm.autoChargeReady,
            isDefault: defaultPm.isDefault,
          }
        : null,
      testingPlans: testingPlans.map((p) => this.serializePlan(p)),
      subscription: subscription
        ? {
            id: subscription.id,
            status: subscription.status,
            interval: subscription.interval,
            autoRenew: subscription.autoRenew && !subscription.cancelAtPeriodEnd && (org?.autoPayEnabled ?? true),
            paymentProvider: subscription.paymentProvider,
            plan: this.serializePlan(subscription.plan),
            currentPeriodStart: subscription.currentPeriodStart,
            currentPeriodEnd: subscription.currentPeriodEnd,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            customPriceCents: subscription.customPriceCents,
            assignedNote:
              assignedAudit && assignedAudit.resourceId === subscription.id
                ? ((assignedAudit.metadata as Record<string, unknown>)?.note as string | undefined) ?? null
                : null,
            effectivePriceCents:
              subscription.customPriceCents ??
              priceForInterval(
                {
                  monthlyPriceCents: subscription.plan.monthlyPriceCents,
                  dailyPriceCents: subscription.plan.dailyPriceCents,
                  weeklyPriceCents: subscription.plan.weeklyPriceCents,
                  annualDiscountPercent: Number(subscription.plan.annualDiscountPercent),
                  isCustomPricing: subscription.plan.isCustomPricing,
                },
                subscription.interval as PayPalBillingInterval,
                subscription.customPriceCents,
              ).amountCents,
            pastDueSince: subscription.pastDueSince,
            lastAutoChargeAt: subscription.lastAutoChargeAt,
            lastAutoChargeError: subscription.lastAutoChargeError,
          }
        : null,
      usage,
      limits,
      overage: overage ? { estimatedCents: overage.totalCents, breakdown: overage } : { estimatedCents: 0, breakdown: null },
    };
  }

  /**
   * Creates or ensures a live recurring PayPal Billing Plan (DAILY / WEEKLY / MONTHLY / ANNUAL)
   * and returns the PayPal plan ID + custom reference for embedded automatic recurring subscription checkout.
   */
  @ApiBearerAuth()
  @Post('billing/paypal/subscriptions')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createPayPalRecurringPlanSession(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { planCode: string; interval?: string; forEmbeddedButtons?: boolean },
    @Req() req: AuthedRequest,
  ) {
    const interval = this.normalizeInterval(body?.interval);
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: body?.planCode } });
    if (!plan || !plan.isActive) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }
    if (plan.isCustomPricing) {
      throw new AppError('VALIDATION_FAILED', 'Enterprise plans require contacting sales.', HttpStatus.BAD_REQUEST);
    }
    const org = await this.prisma.organization.findUnique({ where: { id: auth.organizationId! } });
    if (!org) throw new AppError('NOT_FOUND', 'Organization not found.', HttpStatus.NOT_FOUND);

    const priced = priceForInterval(
      {
        monthlyPriceCents: plan.monthlyPriceCents,
        dailyPriceCents: plan.dailyPriceCents,
        weeklyPriceCents: plan.weeklyPriceCents,
        annualDiscountPercent: Number(plan.annualDiscountPercent),
        isCustomPricing: false,
      },
      interval,
    );
    if (!priced.amountCents || priced.amountCents <= 0) {
      throw new AppError('VALIDATION_FAILED', 'Plan pricing is not configured for this interval.', HttpStatus.BAD_REQUEST);
    }

    let paypalProductId = plan.paypalProductId;
    let paypalPlanId =
      interval === 'DAILY'
        ? plan.paypalDailyPlanId
        : interval === 'WEEKLY'
          ? plan.paypalWeeklyPlanId
          : interval === 'ANNUAL'
            ? plan.paypalAnnualPlanId
            : plan.paypalMonthlyPlanId;

    // Verify cached plan exists on the active PayPal environment (auto-heals Sandbox -> Live switch)
    if (paypalPlanId) {
      const existingRemotePlan = await this.appConfig.paypal.getBillingPlan(paypalPlanId);
      if (!existingRemotePlan || existingRemotePlan.status !== 'ACTIVE') {
        paypalPlanId = null;
        paypalProductId = null;
      }
    }

    if (!paypalProductId) {
      paypalProductId = await this.appConfig.paypal.ensureProduct({
        name: 'Database Orbit Cloud Database Infrastructure',
        description: 'Managed multi-provider cloud database and backend infrastructure subscriptions.',
      });
      await this.prisma.subscriptionPlan.update({
        where: { id: plan.id },
        data: { paypalProductId },
      });
    }

    if (!paypalPlanId) {
      const intervalLabel =
        interval === 'DAILY' ? 'Daily' : interval === 'WEEKLY' ? 'Weekly' : interval === 'ANNUAL' ? 'Annual' : 'Monthly';
      let createdPlan: { id: string; status: string };
      try {
        createdPlan = await this.appConfig.paypal.createBillingPlan({
          productId: paypalProductId,
          name: `Database Orbit ${plan.name} (${intervalLabel} USD)`,
          description: plan.description ?? `Database Orbit ${plan.name} plan billed in USD`,
          amountCents: priced.amountCents,
          interval,
        });
      } catch {
        // Cached productId may be from another environment; recreate product & retry once
        paypalProductId = await this.appConfig.paypal.ensureProduct({
          name: 'Database Orbit Cloud Database Infrastructure',
          description: 'Managed multi-provider cloud database and backend infrastructure subscriptions.',
        });
        await this.prisma.subscriptionPlan.update({
          where: { id: plan.id },
          data: { paypalProductId },
        });
        createdPlan = await this.appConfig.paypal.createBillingPlan({
          productId: paypalProductId,
          name: `Database Orbit ${plan.name} (${intervalLabel} USD)`,
          description: plan.description ?? `Database Orbit ${plan.name} plan billed in USD`,
          amountCents: priced.amountCents,
          interval,
        });
      }
      paypalPlanId = createdPlan.id;
      const updateField =
        interval === 'DAILY'
          ? { paypalDailyPlanId: paypalPlanId }
          : interval === 'WEEKLY'
            ? { paypalWeeklyPlanId: paypalPlanId }
            : interval === 'ANNUAL'
              ? { paypalAnnualPlanId: paypalPlanId }
              : { paypalMonthlyPlanId: paypalPlanId };
      await this.prisma.subscriptionPlan.update({
        where: { id: plan.id },
        data: updateField,
      });
    }

    const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const customId = buildCloudbaseTxRef(org.id, plan.code, interval, nonce);

    if (body?.forEmbeddedButtons) {
      await this.audit.log({
        actorId: auth.userId,
        organizationId: org.id,
        action: 'billing.recurring_plan.prepared',
        resourceType: 'SubscriptionPlan',
        resourceId: plan.code,
        metadata: { interval, paypalPlanId, amountCents: priced.amountCents },
        ipAddress: req.ip,
        requestId: req.requestId,
      });
      return {
        paypalPlanId,
        subscriptionId: null,
        approvalUrl: null,
        customId,
        amountCents: priced.amountCents,
        currency: 'USD',
        interval,
        autoRenew: true,
      };
    }

    const webUrl = this.appConfig.config.webPublicUrl;
    const checkout = await this.appConfig.paypal.createSubscriptionCheckout({
      planId: paypalPlanId,
      customId,
      customerEmail: org.billingEmail ?? auth.email,
      customerName: auth.name || org.name,
      brandName: 'Database Orbit',
      returnUrl: `${webUrl}/dashboard/billing?provider=paypal&status=approved`,
      cancelUrl: `${webUrl}/dashboard/billing?provider=paypal&status=cancelled`,
    });

    await this.audit.log({
      actorId: auth.userId,
      organizationId: org.id,
      action: 'billing.recurring_subscription.created',
      resourceType: 'SubscriptionPlan',
      resourceId: plan.code,
      metadata: { interval, paypalPlanId, subscriptionId: checkout.id, amountCents: priced.amountCents },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    return {
      paypalPlanId,
      subscriptionId: checkout.id,
      approvalUrl: checkout.url,
      customId,
      amountCents: priced.amountCents,
      currency: 'USD',
      interval,
      autoRenew: true,
    };
  }

  @ApiBearerAuth()
  @Post('billing/checkout')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createCheckout(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { planCode: string; interval?: string },
    @Req() req: AuthedRequest,
  ) {
    const interval = this.normalizeInterval(body?.interval);
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: body?.planCode } });
    if (!plan || !plan.isActive) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }
    if (plan.isCustomPricing) {
      throw new AppError('VALIDATION_FAILED', 'Enterprise plans require contacting sales.', HttpStatus.BAD_REQUEST);
    }

    const org = await this.prisma.organization.findUnique({ where: { id: auth.organizationId! } });
    if (!org) throw new AppError('NOT_FOUND', 'Organization not found.', HttpStatus.NOT_FOUND);

    const webUrl = this.appConfig.config.webPublicUrl;

    if (this.appConfig.config.paymentProvider === 'paypal') {
      const sub = await this.createPayPalRecurringPlanSession(auth, { planCode: plan.code, interval }, req);
      return {
        url: sub.approvalUrl,
        subscriptionId: sub.subscriptionId,
        paypalPlanId: sub.paypalPlanId,
        txRef: sub.customId,
        provider: 'paypal',
        mode: this.appConfig.paypal.mode,
      };
    }

    if (plan.monthlyPriceCents === null) {
      throw new AppError('VALIDATION_FAILED', 'Monthly pricing is not configured for this plan.', HttpStatus.BAD_REQUEST);
    }
    const legacyInterval: 'MONTHLY' | 'ANNUAL' = interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';

    if (this.appConfig.config.paymentProvider === 'flutterwave') {
      const priced = priceForInterval(
        {
          monthlyPriceCents: plan.monthlyPriceCents,
          annualDiscountPercent: Number(plan.annualDiscountPercent),
          isCustomPricing: false,
        },
        legacyInterval,
      );
      const amountCents = priced.amountCents ?? plan.monthlyPriceCents;

      let flwPlanId = legacyInterval === 'ANNUAL' ? plan.flutterwaveAnnualPlanId : plan.flutterwaveMonthlyPlanId;
      if (!flwPlanId) {
        const createdPlan = await this.appConfig.flutterwave.createPaymentPlan({
          name: `Database Orbit ${plan.name} (${legacyInterval === 'ANNUAL' ? 'Annual' : 'Monthly'} USD)`,
          amountCents,
          interval: legacyInterval,
        });
        flwPlanId = createdPlan.id;
        await this.prisma.subscriptionPlan.update({
          where: { id: plan.id },
          data:
            legacyInterval === 'ANNUAL'
              ? { flutterwaveAnnualPlanId: flwPlanId }
              : { flutterwaveMonthlyPlanId: flwPlanId },
        });
      }

      const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
      const txRef = buildCloudbaseTxRef(org.id, plan.code, legacyInterval, nonce);
      const logoUrl = webUrl.startsWith('https://') ? `${webUrl.replace(/\/$/, '')}/cloudbase-logo.png` : undefined;
      const checkout = await this.appConfig.flutterwave.createCheckoutLink({
        txRef,
        amountCents,
        customerEmail: auth.email,
        customerName: auth.name || org.name,
        organizationId: org.id,
        planCode: plan.code,
        planName: plan.name,
        interval: legacyInterval,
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
        metadata: { provider: 'flutterwave', interval: legacyInterval, txRef: checkout.txRef, amountCents },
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

    let priceId = legacyInterval === 'ANNUAL' ? plan.stripeAnnualPriceId : plan.stripeMonthlyPriceId;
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
      priceId = legacyInterval === 'ANNUAL' ? synced.annualPriceId : synced.monthlyPriceId;
    }

    const session = await this.appConfig.stripe.createCheckoutSession({
      customerId: stripeCustomerId,
      priceId,
      organizationId: org.id,
      planCode: plan.code,
      interval: legacyInterval,
      successUrl: `${webUrl}/dashboard/billing?checkout=submitted`,
      cancelUrl: `${webUrl}/dashboard/billing?checkout=canceled`,
    });

    await this.audit.log({
      actorId: auth.userId,
      organizationId: org.id,
      action: 'billing.checkout.created',
      resourceType: 'SubscriptionPlan',
      resourceId: plan.code,
      metadata: { provider: 'stripe', interval: legacyInterval, sessionId: session.id },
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
        'Subscriptions are managed directly inside Database Orbit Billing (plan switches, cancellations, and USD PDF invoices).',
        HttpStatus.CONFLICT,
      );
    }
    if (this.appConfig.config.paymentProvider === 'flutterwave') {
      throw new AppError(
        'CAPABILITY_UNSUPPORTED',
        'Flutterwave billing is managed directly inside Database Orbit Billing (plan upgrades, cancellations, and USD invoices).',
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
    @Body() body: { planCode: string; interval?: string },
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
    const interval = body?.interval ? this.normalizeInterval(body.interval) : ((current.interval as PayPalBillingInterval) ?? 'MONTHLY');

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
      include: { plan: true, organization: { include: { owner: { select: { email: true } } } } },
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
      data: atPeriodEnd
        ? { cancelAtPeriodEnd: true, autoRenew: false }
        : { status: 'CANCELED', canceledAt: new Date(), autoRenew: false },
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
    if (!this.appConfig.config.isTest) {
      const recipient = current.organization.billingEmail || current.organization.owner?.email || auth.email;
      void this.emailService
        .sendSubscriptionCanceledEmail({
          to: recipient,
          organizationName: current.organization.name,
          planName: current.plan.name,
          atPeriodEnd,
          periodEndDate: current.currentPeriodEnd
            ? new Date(current.currentPeriodEnd).toLocaleDateString('en-US', {
                year: 'numeric',
                month: 'short',
                day: '2-digit',
                timeZone: 'UTC',
              })
            : undefined,
        })
        .catch(() => {});
    }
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
    if (current.paymentProvider === 'PAYPAL' && this.appConfig.paypal.isConfigured && current.externalSubscriptionId?.startsWith('pp_sub_')) {
      const ppSubId = current.externalSubscriptionId.replace(/^pp_sub_/, '');
      if (!ppSubId.startsWith('ord_') && !ppSubId.startsWith('sale_')) {
        await this.appConfig.paypal.activateSubscription(ppSubId).catch(() => {});
      }
    }
    if (current.stripeSubscriptionId && this.appConfig.config.paymentProvider === 'stripe') {
      await this.appConfig.stripe.resumeSubscription(current.stripeSubscriptionId);
    }
    await this.prisma.subscription.update({
      where: { id: current.id },
      data: { cancelAtPeriodEnd: false, autoRenew: true },
    });
    return { resumed: true };
  }
}
