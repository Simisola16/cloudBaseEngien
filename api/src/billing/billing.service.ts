import { randomBytes } from 'crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  billingIntervalDurationMs,
  buildCloudbaseTxRef,
  dunningAction,
  interpretFlutterwaveEvent,
  interpretPayPalEvent,
  interpretStripeEvent,
  ledgerKey,
  parseCloudbaseTxRef,
  priceForInterval,
  type FlutterwaveWebhookPayload,
  type PayPalBillingInterval,
  type PayPalWebhookHeaders,
  type PayPalWebhookPayload,
  type StripeEventLike,
  type VerifiedCardMetadata,
} from '@cloudbase/billing';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AppError } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { InvoicePdfService, type InvoicePdfData, type InvoicePdfLineItem } from './invoice-pdf.service';

@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly invoicePdf: InvoicePdfService,
    private readonly emailService: EmailService,
  ) {}

  async processStripeWebhook(rawBody: Buffer | string, signature: string | undefined) {
    const event = this.appConfig.stripe.constructEvent(rawBody, signature);
    return this.applyVerifiedEvent(event as unknown as StripeEventLike);
  }

  /**
   * Verified PayPal REST API webhook handler.
   * Cryptographically verifies webhook signature via PayPal /v1/notifications/verify-webhook-signature,
   * deduplicates via WebhookEvent(source: 'PAYPAL', eventId), and applies subscription/invoice/ledger changes idempotently.
   */
  async processPayPalWebhook(payload: PayPalWebhookPayload, headers: PayPalWebhookHeaders) {
    await this.appConfig.paypal.verifyWebhookSignature(headers, payload);
    const effect = interpretPayPalEvent(payload);

    if (effect.type === 'IGNORED') {
      return { received: true, duplicate: false, ignored: true };
    }

    const existing = await this.prisma.webhookEvent.findUnique({
      where: { source_eventId: { source: 'PAYPAL', eventId: effect.eventId } },
    });
    if (existing && (existing.status === 'PROCESSED' || existing.status === 'IGNORED')) {
      return { received: true, duplicate: true };
    }

    const record =
      existing ??
      (await this.prisma.webhookEvent.create({
        data: {
          source: 'PAYPAL',
          eventId: effect.eventId,
          type: payload.event_type ?? effect.type,
          payload: payload as never,
          status: 'RECEIVED',
          attempts: 1,
        },
      }));

    try {
      if (effect.type === 'SUBSCRIPTION_ACTIVATED') {
        const parsed = parseCloudbaseTxRef(effect.customId);
        const organizationId = effect.organizationId ?? parsed.organizationId;
        const planCode = effect.planCode ?? parsed.planCode;
        const interval = effect.interval ?? parsed.interval ?? 'MONTHLY';
        if (organizationId && planCode) {
          await this.upsertPayPalSubscription({
            organizationId,
            planCode,
            interval,
            paypalSubscriptionId: effect.subscriptionId,
            periodStart: effect.activatedAt,
            periodEnd: effect.nextBillingTime,
          });
        }
      } else if (effect.type === 'SALE_COMPLETED') {
        if (effect.currency !== 'USD') {
          throw new AppError('VALIDATION_FAILED', `Expected USD payment, received ${effect.currency}.`, HttpStatus.BAD_REQUEST);
        }
        let organizationId = effect.organizationId;
        let planCode = effect.planCode;
        let interval: PayPalBillingInterval = effect.interval ?? 'MONTHLY';

        if ((!organizationId || !planCode) && effect.subscriptionId) {
          const existingSub = await this.prisma.subscription.findUnique({
            where: { externalSubscriptionId: `pp_sub_${effect.subscriptionId}` },
            include: { plan: true },
          });
          if (existingSub) {
            organizationId = existingSub.organizationId;
            planCode = existingSub.plan.code;
            interval = (existingSub.interval as PayPalBillingInterval) ?? 'MONTHLY';
          } else if (this.appConfig.paypal.isConfigured && !this.appConfig.config.isTest) {
            const subInfo = await this.appConfig.paypal.getSubscription(effect.subscriptionId);
            const parsed = parseCloudbaseTxRef(subInfo.customId ?? undefined);
            organizationId = organizationId ?? parsed.organizationId;
            planCode = planCode ?? parsed.planCode;
            interval = parsed.interval ?? interval;
          }
        }

        if (organizationId && planCode) {
          const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: planCode } });
          if (plan && !plan.isCustomPricing) {
            const expected = priceForInterval(
              {
                monthlyPriceCents: plan.monthlyPriceCents,
                dailyPriceCents: plan.dailyPriceCents,
                weeklyPriceCents: plan.weeklyPriceCents,
                annualDiscountPercent: Number(plan.annualDiscountPercent),
                isCustomPricing: false,
              },
              interval,
            );
            if (expected.amountCents !== null && effect.amountCents < expected.amountCents) {
              throw new AppError('PAYMENT_REQUIRED', 'Webhook payment amount is less than required plan price.', HttpStatus.BAD_REQUEST);
            }
          }
          await this.applyVerifiedPayPalSale({
            organizationId,
            planCode,
            interval,
            paypalSubscriptionId: effect.subscriptionId ?? `sale_${effect.saleId}`,
            saleId: effect.saleId,
            customId: effect.customId,
            amountCents: effect.amountCents,
            currency: 'USD',
            paidAt: effect.paidAt,
          });
        }
      } else if (effect.type === 'PAYMENT_FAILED') {
        let orgId = effect.organizationId;
        const sub = effect.subscriptionId
          ? await this.prisma.subscription.findUnique({
              where: { externalSubscriptionId: `pp_sub_${effect.subscriptionId}` },
            })
          : orgId
            ? await this.prisma.subscription.findFirst({
                where: { organizationId: orgId, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
                orderBy: { createdAt: 'desc' },
              })
            : null;
        orgId = orgId ?? sub?.organizationId;
        if (orgId) {
          await this.prisma.payment.create({
            data: {
              organizationId: orgId,
              paymentProvider: 'PAYPAL',
              amountCents: effect.amountCents,
              currency: effect.currency || 'USD',
              status: 'FAILED',
              failureCode: 'paypal_payment_failed',
              failureMessage: effect.reason,
            },
          });
          if (sub) {
            const attempts = sub.paymentRetryCount + 1;
            const action = dunningAction(attempts);
            await this.prisma.subscription.update({
              where: { id: sub.id },
              data: {
                status: action === 'SUSPEND' ? 'UNPAID' : 'PAST_DUE',
                pastDueSince: sub.pastDueSince ?? new Date(),
                paymentRetryCount: attempts,
              },
            });
          }
          await this.notifications.create({
            organizationId: orgId,
            type: 'billing.payment_failed',
            title: 'Subscription payment failed',
            body: 'Your USD subscription payment could not be completed. Please update your card details in Billing.',
            metadata: { subscriptionId: effect.subscriptionId },
          });
        }
      } else if (effect.type === 'SUBSCRIPTION_CANCELED') {
        await this.prisma.subscription.updateMany({
          where: { externalSubscriptionId: `pp_sub_${effect.subscriptionId}` },
          data: { status: 'CANCELED', canceledAt: effect.canceledAt, cancelAtPeriodEnd: false },
        });
      } else if (effect.type === 'SUBSCRIPTION_SUSPENDED') {
        await this.prisma.subscription.updateMany({
          where: { externalSubscriptionId: `pp_sub_${effect.subscriptionId}` },
          data: { status: 'UNPAID', pastDueSince: effect.suspendedAt },
        });
      } else if (effect.type === 'SALE_REFUNDED' && effect.saleId) {
        const payment = await this.prisma.payment.findUnique({
          where: { externalTransactionId: `pp_sale_${effect.saleId}` },
        });
        if (payment) {
          const refundedTotal = payment.refundedCents + effect.amountCents;
          await this.prisma.payment.update({
            where: { id: payment.id },
            data: {
              refundedCents: Math.min(payment.amountCents, refundedTotal),
              status: refundedTotal >= payment.amountCents ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
            },
          });
          const key = ledgerKey('paypal-refund', effect.refundId);
          await this.prisma.billingLedgerEntry.upsert({
            where: { idempotencyKey: key },
            update: {},
            create: {
              organizationId: payment.organizationId,
              type: 'REFUND',
              amountCents: -Math.abs(effect.amountCents),
              currency: 'USD',
              description: `Subscription refund ${effect.refundId}`,
              referenceType: 'Payment',
              referenceId: payment.id,
              idempotencyKey: key,
              isFinal: true,
            },
          });
        }
      }

      await this.prisma.webhookEvent.update({
        where: { id: record.id },
        data: { status: 'PROCESSED', processedAt: new Date() },
      });

      await this.audit.log({
        actorType: 'SYSTEM',
        action: `billing.webhook.paypal.${effect.type.toLowerCase()}`,
        resourceType: 'WebhookEvent',
        resourceId: record.id,
        metadata: { eventId: effect.eventId },
      });

      return { received: true, duplicate: false };
    } catch (err) {
      await this.prisma.webhookEvent.update({
        where: { id: record.id },
        data: { status: 'FAILED', error: (err as Error).message },
      });
      throw err;
    }
  }

  /**
   * Resolves the authoritative USD charge amount for an organization + plan + interval.
   * Honors any admin-assigned customPriceCents on the organization's subscription (including
   * Custom / Enterprise plans), otherwise falls back to the standard retail interval price.
   */
  private async resolveEffectivePlanPriceCents(
    organizationId: string,
    plan: {
      id: string;
      monthlyPriceCents: number | null;
      dailyPriceCents: number | null;
      weeklyPriceCents: number | null;
      annualDiscountPercent: unknown;
      isCustomPricing: boolean;
    },
    interval: PayPalBillingInterval,
  ): Promise<{ amountCents: number; customPriceCents: number | null }> {
    const assignedSub = await this.prisma.subscription.findFirst({
      where: { organizationId, planId: plan.id, customPriceCents: { not: null } },
      orderBy: { updatedAt: 'desc' },
    });
    if (assignedSub?.customPriceCents != null) {
      return { amountCents: assignedSub.customPriceCents, customPriceCents: assignedSub.customPriceCents };
    }
    if (plan.isCustomPricing) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Custom and Enterprise plans require an administrator-assigned quote before checkout.',
        HttpStatus.BAD_REQUEST,
      );
    }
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
    if (priced.amountCents === null || priced.amountCents <= 0) {
      throw new AppError('VALIDATION_FAILED', 'Plan pricing is not configured for this billing interval.', HttpStatus.BAD_REQUEST);
    }
    return { amountCents: priced.amountCents, customPriceCents: null };
  }

  /**
   * Creates an authoritative server-side PayPal Orders v2 checkout order for embedded Card Fields & PayPal Buttons.
   */
  async createPayPalOrder(params: {
    organizationId: string;
    actorId: string;
    planCode: string;
    interval: PayPalBillingInterval;
    ipAddress?: string;
    requestId?: string;
  }) {
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: params.planCode } });
    if (!plan || !plan.isActive) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }
    const { amountCents } = await this.resolveEffectivePlanPriceCents(params.organizationId, plan, params.interval);
    if (amountCents <= 0) {
      throw new AppError('VALIDATION_FAILED', 'Complimentary ($0) custom plans do not require card checkout.', HttpStatus.BAD_REQUEST);
    }
    const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const customId = buildCloudbaseTxRef(params.organizationId, plan.code, params.interval, nonce);
    const intervalLabel =
      params.interval === 'DAILY'
        ? 'Daily'
        : params.interval === 'WEEKLY'
          ? 'Weekly'
          : params.interval === 'ANNUAL'
            ? 'Annual'
            : 'Monthly';
    const description = `Database Orbit ${plan.name} Plan (${intervalLabel} USD)`;

    const order = await this.appConfig.paypal.createOrder({
      amountCents,
      description,
      customId,
      vaultForRecurring: true,
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'billing.paypal.order_created',
      resourceType: 'SubscriptionPlan',
      resourceId: plan.code,
      metadata: { orderId: order.id, interval: params.interval, amountCents, mode: this.appConfig.paypal.mode },
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    return {
      orderId: order.id,
      status: order.status,
      amountCents,
      currency: 'USD',
      planCode: plan.code,
      planName: plan.name,
      interval: params.interval,
      mode: this.appConfig.paypal.mode,
    };
  }

  /**
   * Captures a PayPal Orders v2 order submitted from the embedded Card Fields form,
   * validates USD amount and organization ownership server-side, records masked card details
   * into Payment Settings, and activates the subscription idempotently.
   */
  async captureAndApplyPayPalOrder(organizationId: string, orderId: string, actorId?: string) {
    if (!orderId) {
      throw new AppError('VALIDATION_FAILED', 'orderId is required.', HttpStatus.BAD_REQUEST);
    }
    const captured = await this.appConfig.paypal.captureOrder(orderId);
    if (captured.status !== 'COMPLETED') {
      throw new AppError(
        'PAYMENT_REQUIRED',
        `Card payment was not completed (status: ${captured.status}).`,
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    if (captured.currency !== 'USD') {
      throw new AppError('VALIDATION_FAILED', `Expected USD payment, received ${captured.currency}.`, HttpStatus.BAD_REQUEST);
    }

    const parsed = parseCloudbaseTxRef(captured.customId ?? undefined);
    if (parsed.organizationId !== organizationId) {
      throw new AppError('FORBIDDEN', 'Order does not belong to the active organization.', HttpStatus.FORBIDDEN);
    }
    const planCode = parsed.planCode;
    const interval: PayPalBillingInterval = parsed.interval ?? 'MONTHLY';
    if (!planCode) {
      throw new AppError('VALIDATION_FAILED', 'Unable to determine subscription plan from order reference.', HttpStatus.BAD_REQUEST);
    }

    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: planCode } });
    if (!plan || !plan.isActive) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }
    const { amountCents: expectedAmountCents } = await this.resolveEffectivePlanPriceCents(organizationId, plan, interval);
    if (expectedAmountCents > 0 && captured.amountCents < expectedAmountCents) {
      throw new AppError('PAYMENT_REQUIRED', 'Captured amount is less than the required plan price.', HttpStatus.PAYMENT_REQUIRED);
    }

    // Save verified masked card + permanent vault token + network reference into Payment Settings automatically
    let savedPaymentMethodId: string | undefined;
    if (captured.cardLastDigits) {
      const pm = await this.saveVerifiedCardRecord(organizationId, actorId, {
        vaultTokenId: captured.vaultTokenId,
        providerCustomerId: captured.providerCustomerId,
        networkTxId: captured.networkTxId,
        networkTxNetwork: captured.networkTxNetwork,
        networkTxDate: captured.networkTxDate,
        cardholderName: captured.cardholderName,
        brand: (captured.cardBrand ?? 'CARD').toUpperCase(),
        last4: captured.cardLastDigits,
        expiryMonth: captured.cardExpiryMonth,
        expiryYear: captured.cardExpiryYear,
        billingCountry: null,
        autoChargeReady: Boolean(captured.vaultTokenId),
      });
      savedPaymentMethodId = pm.id;
    }

    const result = await this.applyVerifiedPayPalSale({
      organizationId,
      planCode,
      interval,
      paypalSubscriptionId: `ord_${captured.orderId}`,
      saleId: captured.captureId,
      customId: captured.customId ?? undefined,
      amountCents: captured.amountCents,
      currency: 'USD',
      paidAt: captured.paidAt,
      paymentMethodId: savedPaymentMethodId,
    });

    return {
      verified: true,
      orderId: captured.orderId,
      captureId: captured.captureId,
      amountCents: captured.amountCents,
      currency: 'USD',
      cardBrand: captured.cardBrand,
      cardLastDigits: captured.cardLastDigits,
      autoChargeReady: Boolean(captured.vaultTokenId),
      subscription: result.subscription,
    };
  }

  /**
   * Server-side verification invoked after recurring subscription approval.
   * Never trusts client redirect parameters — verifies directly with PayPal GET /v1/billing/subscriptions/:id.
   */
  async verifyAndApplyPayPalSubscription(organizationId: string, subscriptionId: string) {
    if (!subscriptionId) {
      throw new AppError('VALIDATION_FAILED', 'subscriptionId is required.', HttpStatus.BAD_REQUEST);
    }
    const verified = await this.appConfig.paypal.getSubscription(subscriptionId);
    if (verified.status !== 'ACTIVE' && verified.status !== 'APPROVED') {
      throw new AppError(
        'PAYMENT_REQUIRED',
        `Subscription is not active yet (status: ${verified.status}).`,
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    if (verified.currency !== 'USD') {
      throw new AppError('VALIDATION_FAILED', `Expected USD subscription, received ${verified.currency}.`, HttpStatus.BAD_REQUEST);
    }

    const parsed = parseCloudbaseTxRef(verified.customId ?? undefined);
    if (parsed.organizationId !== organizationId) {
      throw new AppError('FORBIDDEN', 'Subscription does not belong to the active organization.', HttpStatus.FORBIDDEN);
    }
    const planCode = parsed.planCode;
    const interval: PayPalBillingInterval = parsed.interval ?? 'MONTHLY';
    if (!planCode) {
      throw new AppError('VALIDATION_FAILED', 'Unable to determine subscription plan from reference.', HttpStatus.BAD_REQUEST);
    }

    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: planCode } });
    if (!plan || !plan.isActive) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }
    const expectedPrice = priceForInterval(
      {
        monthlyPriceCents: plan.monthlyPriceCents,
        dailyPriceCents: plan.dailyPriceCents,
        weeklyPriceCents: plan.weeklyPriceCents,
        annualDiscountPercent: Number(plan.annualDiscountPercent),
        isCustomPricing: plan.isCustomPricing,
      },
      interval,
    );
    const amountCents = verified.lastPaymentAmountCents ?? verified.amountCents ?? expectedPrice.amountCents ?? plan.monthlyPriceCents ?? 0;
    if (expectedPrice.amountCents !== null && amountCents < expectedPrice.amountCents) {
      throw new AppError('PAYMENT_REQUIRED', 'Paid amount is less than the required plan price.', HttpStatus.PAYMENT_REQUIRED);
    }

    const paidAt = verified.lastPaymentTime ?? verified.startTime ?? new Date();
    const saleId = verified.lastPaymentId ?? `init_${verified.id}`;
    const result = await this.applyVerifiedPayPalSale({
      organizationId,
      planCode,
      interval,
      paypalSubscriptionId: verified.id,
      saleId,
      customId: verified.customId ?? undefined,
      amountCents,
      currency: 'USD',
      paidAt,
      periodEnd: verified.nextBillingTime ?? undefined,
    });

    return {
      verified: true,
      subscriptionId: verified.id,
      status: verified.status,
      amountCents,
      currency: 'USD',
      autoRenew: true,
      nextBillingTime: result.subscription.currentPeriodEnd,
      subscription: result.subscription,
    };
  }

  async recordVerifiedRenewalSale(params: {
    organizationId: string;
    planCode: string;
    interval: PayPalBillingInterval;
    paypalSubscriptionId: string;
    saleId: string;
    customId?: string;
    amountCents: number;
    paidAt: Date;
    periodEnd?: Date;
    paymentMethodId?: string;
    ledgerIdempotencyKey?: string;
  }) {
    return this.applyVerifiedPayPalSale({
      ...params,
      currency: 'USD',
    });
  }

  private async upsertPayPalSubscription(params: {
    organizationId: string;
    planCode: string;
    interval: PayPalBillingInterval;
    paypalSubscriptionId: string;
    periodStart: Date;
    periodEnd?: Date;
    paymentMethodId?: string;
  }) {
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: params.planCode } });
    if (!plan) {
      throw new AppError('NOT_FOUND', `Plan ${params.planCode} not found.`, HttpStatus.NOT_FOUND);
    }
    const periodEnd = params.periodEnd ?? new Date(params.periodStart.getTime() + billingIntervalDurationMs(params.interval));
    const externalSubscriptionId = `pp_sub_${params.paypalSubscriptionId}`;

    const existingSub = await this.prisma.subscription.findFirst({
      where: { organizationId: params.organizationId },
      orderBy: { updatedAt: 'desc' },
    });

    const keepCustomPrice =
      existingSub && existingSub.planId === plan.id ? existingSub.customPriceCents : null;

    const subscription = existingSub
      ? await this.prisma.subscription.update({
          where: { id: existingSub.id },
          data: {
            planId: plan.id,
            status: 'ACTIVE',
            interval: params.interval,
            paymentProvider: 'PAYPAL',
            externalSubscriptionId,
            currentPeriodStart: params.periodStart,
            currentPeriodEnd: periodEnd,
            autoRenew: true,
            customPriceCents: keepCustomPrice,
            ...(params.paymentMethodId ? { paymentMethodId: params.paymentMethodId } : {}),
            lastAutoChargeAt: params.periodStart,
            lastAutoChargeError: null,
            cancelAtPeriodEnd: false,
            canceledAt: null,
            pastDueSince: null,
            paymentRetryCount: 0,
          },
        })
      : await this.prisma.subscription.create({
          data: {
            organizationId: params.organizationId,
            planId: plan.id,
            status: 'ACTIVE',
            interval: params.interval,
            paymentProvider: 'PAYPAL',
            externalSubscriptionId,
            currentPeriodStart: params.periodStart,
            currentPeriodEnd: periodEnd,
            autoRenew: true,
            paymentMethodId: params.paymentMethodId ?? null,
            lastAutoChargeAt: params.periodStart,
          },
        });

    return { subscription, plan, periodEnd };
  }

  private async applyVerifiedPayPalSale(params: {
    organizationId: string;
    planCode: string;
    interval: PayPalBillingInterval;
    paypalSubscriptionId: string;
    saleId: string;
    customId?: string;
    amountCents: number;
    currency: string;
    paidAt: Date;
    periodEnd?: Date;
    paymentMethodId?: string;
    ledgerIdempotencyKey?: string;
  }) {
    const { subscription, plan, periodEnd } = await this.upsertPayPalSubscription({
      organizationId: params.organizationId,
      planCode: params.planCode,
      interval: params.interval,
      paypalSubscriptionId: params.paypalSubscriptionId,
      periodStart: params.paidAt,
      periodEnd: params.periodEnd,
      paymentMethodId: params.paymentMethodId,
    });

    const externalInvoiceId = `pp_inv_${params.saleId}`;
    const invoiceNumber = `CB-INV-${params.saleId.replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()}`;

    const invoice = await this.prisma.invoice.upsert({
      where: { externalInvoiceId },
      update: {
        status: 'PAID',
        amountPaidCents: params.amountCents,
        paidAt: params.paidAt,
      },
      create: {
        organizationId: params.organizationId,
        subscriptionId: subscription.id,
        externalInvoiceId,
        number: invoiceNumber,
        status: 'PAID',
        amountDueCents: params.amountCents,
        amountPaidCents: params.amountCents,
        currency: 'USD',
        periodStart: params.paidAt,
        periodEnd,
        issuedAt: params.paidAt,
        paidAt: params.paidAt,
      },
    });

    const externalTransactionId = `pp_sale_${params.saleId}`;
    await this.prisma.payment.upsert({
      where: { externalTransactionId },
      update: {
        status: 'SUCCEEDED',
        amountCents: params.amountCents,
        paidAt: params.paidAt,
      },
      create: {
        organizationId: params.organizationId,
        invoiceId: invoice.id,
        paymentProvider: 'PAYPAL',
        externalTransactionId,
        txRef: params.customId ?? null,
        amountCents: params.amountCents,
        currency: 'USD',
        status: 'SUCCEEDED',
        paidAt: params.paidAt,
      },
    });

    const key = params.ledgerIdempotencyKey ?? ledgerKey('paypal-sale-paid', params.saleId);
    await this.prisma.billingLedgerEntry.upsert({
      where: { idempotencyKey: key },
      update: {},
      create: {
        organizationId: params.organizationId,
        type: 'SUBSCRIPTION_CHARGE',
        amountCents: params.amountCents,
        currency: 'USD',
        description: `Database Orbit USD subscription payment (${plan.name} · ${params.interval})`,
        referenceType: 'Invoice',
        referenceId: invoice.id,
        idempotencyKey: key,
        isFinal: true,
      },
    });

    // Automatically email official PDF invoice receipt (non-blocking)
    if (!this.appConfig.config.isTest) {
      void this.sendInvoiceByEmail(invoice.id, { organizationId: params.organizationId }).catch(() => {});
    }

    return { subscription, invoice };
  }

  /**
   * Records a verified PayPal capture / vaulted card charge for a standalone Cloud VPS order or renewal.
   * Saves any verified card metadata + vault token into Payment Settings, creates an authoritative USD
   * Invoice + Payment + immutable BillingLedgerEntry, and emails the branded PDF receipt.
   */
  async recordVerifiedVpsPayment(params: {
    organizationId: string;
    actorId?: string;
    vpsId: string;
    description: string;
    subtext?: string;
    orderId: string;
    captureId: string;
    customId?: string;
    amountCents: number;
    paidAt: Date;
    periodStart: Date;
    periodEnd: Date;
    ledgerIdempotencyKey?: string;
    invoicePrefix?: string;
    card?: {
      vaultTokenId?: string | null;
      providerCustomerId?: string | null;
      networkTxId?: string | null;
      networkTxNetwork?: string | null;
      networkTxDate?: string | null;
      cardholderName?: string | null;
      brand?: string | null;
      last4?: string | null;
      expiryMonth?: number | null;
      expiryYear?: number | null;
    };
  }) {
    let savedPaymentMethodId: string | undefined;
    if (params.card?.last4) {
      const pm = await this.saveVerifiedCardRecord(params.organizationId, params.actorId, {
        vaultTokenId: params.card.vaultTokenId ?? null,
        providerCustomerId: params.card.providerCustomerId ?? null,
        networkTxId: params.card.networkTxId ?? null,
        networkTxNetwork: params.card.networkTxNetwork ?? null,
        networkTxDate: params.card.networkTxDate ?? null,
        cardholderName: params.card.cardholderName ?? null,
        brand: (params.card.brand ?? 'CARD').toUpperCase(),
        last4: params.card.last4,
        expiryMonth: params.card.expiryMonth ?? null,
        expiryYear: params.card.expiryYear ?? null,
        billingCountry: null,
        autoChargeReady: Boolean(params.card.vaultTokenId),
      });
      savedPaymentMethodId = pm.id;
    }

    const prefix = params.invoicePrefix || 'DO-VPS';
    const externalInvoiceId = `pp_vps_inv_${params.captureId}`;
    const invoiceNumber = `${prefix}-${params.captureId.replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()}`;

    const invoice = await this.prisma.invoice.upsert({
      where: { externalInvoiceId },
      update: {
        status: 'PAID',
        amountPaidCents: params.amountCents,
        paidAt: params.paidAt,
      },
      create: {
        organizationId: params.organizationId,
        subscriptionId: null,
        externalInvoiceId,
        number: invoiceNumber,
        status: 'PAID',
        amountDueCents: params.amountCents,
        amountPaidCents: params.amountCents,
        currency: 'USD',
        periodStart: params.periodStart,
        periodEnd: params.periodEnd,
        issuedAt: params.paidAt,
        paidAt: params.paidAt,
      },
    });

    const externalTransactionId = `pp_vps_sale_${params.captureId}`;
    await this.prisma.payment.upsert({
      where: { externalTransactionId },
      update: {
        status: 'SUCCEEDED',
        amountCents: params.amountCents,
        paidAt: params.paidAt,
      },
      create: {
        organizationId: params.organizationId,
        invoiceId: invoice.id,
        paymentProvider: 'PAYPAL',
        externalTransactionId,
        txRef: params.customId ?? null,
        amountCents: params.amountCents,
        currency: 'USD',
        status: 'SUCCEEDED',
        paidAt: params.paidAt,
      },
    });

    const key = params.ledgerIdempotencyKey ?? ledgerKey('paypal-vps-paid', params.captureId);
    await this.prisma.billingLedgerEntry.upsert({
      where: { idempotencyKey: key },
      update: {},
      create: {
        organizationId: params.organizationId,
        type: 'SUBSCRIPTION_CHARGE',
        amountCents: params.amountCents,
        currency: 'USD',
        description: params.subtext ? `${params.description} — ${params.subtext}` : params.description,
        referenceType: 'Invoice',
        referenceId: invoice.id,
        idempotencyKey: key,
        isFinal: true,
      },
    });

    if (!this.appConfig.config.isTest) {
      void this.sendInvoiceByEmail(invoice.id, { organizationId: params.organizationId }).catch(() => {});
    }

    return { invoice, savedPaymentMethodId };
  }

  // ─────────────────── Payment Settings & Saved Cards ───────────────────

  private sanitizePaymentMethod(pm: {
    id: string;
    type: string;
    provider: string;
    cardholderName: string | null;
    brand: string;
    last4: string;
    expiryMonth: number | null;
    expiryYear: number | null;
    billingCountry: string | null;
    isDefault: boolean;
    autoChargeReady: boolean;
    status: string;
    verifiedAt: Date;
    createdAt: Date;
  }) {
    // Never expose vaultTokenId or providerCustomerId to browser clients
    return {
      id: pm.id,
      type: pm.type,
      brand: pm.brand,
      last4: pm.last4,
      cardholderName: pm.cardholderName,
      expiryMonth: pm.expiryMonth,
      expiryYear: pm.expiryYear,
      billingCountry: pm.billingCountry,
      isDefault: pm.isDefault,
      autoChargeReady: pm.autoChargeReady,
      status: pm.status,
      verifiedAt: pm.verifiedAt,
      createdAt: pm.createdAt,
    };
  }

  private async saveVerifiedCardRecord(
    organizationId: string,
    actorId: string | undefined,
    meta: VerifiedCardMetadata,
    setAsDefault?: boolean,
  ) {
    const existingActive = await this.prisma.paymentMethod.findMany({
      where: { organizationId, status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
    });

    // Avoid duplicating the exact same card (brand + last4 + expiry); upgrade its vaultTokenId if newly vaulted
    const duplicate = existingActive.find(
      (m) =>
        m.brand.toUpperCase() === meta.brand.toUpperCase() &&
        m.last4 === meta.last4 &&
        (meta.expiryMonth == null || m.expiryMonth === meta.expiryMonth) &&
        (meta.expiryYear == null || m.expiryYear === meta.expiryYear),
    );

    const shouldBeDefault = setAsDefault ?? (existingActive.length === 0 || Boolean(duplicate?.isDefault));

    return this.prisma.$transaction(async (tx) => {
      if (shouldBeDefault) {
        await tx.paymentMethod.updateMany({
          where: { organizationId, status: 'ACTIVE' },
          data: { isDefault: false },
        });
      }

      if (duplicate) {
        return tx.paymentMethod.update({
          where: { id: duplicate.id },
          data: {
            ...(meta.vaultTokenId ? { vaultTokenId: meta.vaultTokenId, autoChargeReady: true } : {}),
            ...(meta.providerCustomerId ? { providerCustomerId: meta.providerCustomerId } : {}),
            ...(meta.networkTxId ? { networkTxId: meta.networkTxId } : {}),
            ...(meta.networkTxNetwork ? { networkTxNetwork: meta.networkTxNetwork } : {}),
            ...(meta.networkTxDate ? { networkTxDate: meta.networkTxDate } : {}),
            ...(meta.cardholderName ? { cardholderName: meta.cardholderName } : {}),
            ...(meta.expiryMonth != null ? { expiryMonth: meta.expiryMonth } : {}),
            ...(meta.expiryYear != null ? { expiryYear: meta.expiryYear } : {}),
            isDefault: shouldBeDefault,
            verifiedAt: new Date(),
          },
        });
      }

      return tx.paymentMethod.create({
        data: {
          organizationId,
          createdById: actorId ?? null,
          provider: 'PAYPAL',
          type: 'CARD',
          vaultTokenId: meta.vaultTokenId,
          providerCustomerId: meta.providerCustomerId,
          networkTxId: meta.networkTxId,
          networkTxNetwork: meta.networkTxNetwork,
          networkTxDate: meta.networkTxDate,
          cardholderName: meta.cardholderName,
          brand: meta.brand,
          last4: meta.last4,
          expiryMonth: meta.expiryMonth,
          expiryYear: meta.expiryYear,
          billingCountry: meta.billingCountry,
          isDefault: shouldBeDefault,
          autoChargeReady: meta.autoChargeReady,
          status: 'ACTIVE',
          verifiedAt: new Date(),
        },
      });
    });
  }

  async getPaymentSettings(organizationId: string) {
    const [org, methods, subscription] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        include: { owner: { select: { name: true, email: true } } },
      }),
      this.prisma.paymentMethod.findMany({
        where: { organizationId, status: 'ACTIVE' },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      }),
      this.prisma.subscription.findFirst({
        where: { organizationId, status: { not: 'CANCELED' } },
        include: { plan: true, paymentMethod: true },
        orderBy: { updatedAt: 'desc' },
      }),
    ]);

    if (!org) {
      throw new AppError('NOT_FOUND', 'Organization not found.', HttpStatus.NOT_FOUND);
    }

    const sanitizedMethods = methods.map((m) => this.sanitizePaymentMethod(m));
    const defaultMethod = sanitizedMethods.find((m) => m.isDefault) ?? sanitizedMethods[0] ?? null;

    let nextChargeAmountCents: number | null = null;
    if (subscription && !subscription.plan.isCustomPricing) {
      const p = priceForInterval(
        {
          monthlyPriceCents: subscription.plan.monthlyPriceCents,
          dailyPriceCents: subscription.plan.dailyPriceCents,
          weeklyPriceCents: subscription.plan.weeklyPriceCents,
          annualDiscountPercent: Number(subscription.plan.annualDiscountPercent),
          isCustomPricing: subscription.plan.isCustomPricing,
        },
        (subscription.interval as PayPalBillingInterval) ?? 'MONTHLY',
        subscription.customPriceCents,
      );
      nextChargeAmountCents = p.amountCents;
    }

    const isNativeRecurring = Boolean(
      subscription?.externalSubscriptionId?.startsWith('pp_sub_') &&
        !subscription.externalSubscriptionId.startsWith('pp_sub_ord_') &&
        !subscription.externalSubscriptionId.startsWith('pp_sub_sale_'),
    );

    return {
      autoPayEnabled: org.autoPayEnabled,
      billingEmail: org.billingEmail ?? org.owner?.email ?? '',
      billingConfigured: this.appConfig.paypal.isConfigured,
      paypalClientId: this.appConfig.paypal.clientIdValue,
      paypalMode: this.appConfig.paypal.mode,
      paymentMethods: sanitizedMethods,
      defaultPaymentMethod: defaultMethod,
      activeSubscription: subscription
        ? {
            id: subscription.id,
            planCode: subscription.plan.code,
            planName: subscription.plan.name,
            status: subscription.status,
            interval: subscription.interval,
            paymentProvider: subscription.paymentProvider,
            autoRenew: subscription.autoRenew && !subscription.cancelAtPeriodEnd && org.autoPayEnabled,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            currentPeriodStart: subscription.currentPeriodStart,
            currentPeriodEnd: subscription.currentPeriodEnd,
            nextChargeAmountCents,
            lastAutoChargeAt: subscription.lastAutoChargeAt,
            lastAutoChargeError: subscription.lastAutoChargeError,
            billingEngine: isNativeRecurring
              ? 'RECURRING_MANDATE'
              : defaultMethod?.autoChargeReady
                ? 'VAULT_AUTO_CHARGE'
                : 'CARD_ON_FILE',
          }
        : null,
    };
  }

  async updatePaymentSettings(
    organizationId: string,
    actorId: string,
    body: { autoPayEnabled?: boolean; billingEmail?: string },
  ) {
    const patch: { autoPayEnabled?: boolean; billingEmail?: string | null } = {};
    if (typeof body.autoPayEnabled === 'boolean') {
      patch.autoPayEnabled = body.autoPayEnabled;
    }
    if (body.billingEmail !== undefined) {
      const trimmed = body.billingEmail.trim();
      if (trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        throw new AppError('VALIDATION_FAILED', 'Please enter a valid billing email address.', HttpStatus.BAD_REQUEST);
      }
      patch.billingEmail = trimmed || null;
    }

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: patch,
    });

    if (typeof body.autoPayEnabled === 'boolean') {
      const activeSub = await this.prisma.subscription.findFirst({
        where: {
          organizationId,
          status: { in: ['ACTIVE', 'PAST_DUE'] },
          paymentProvider: { not: 'ADMIN_TRIAL' },
        },
        orderBy: { updatedAt: 'desc' },
      });
      if (activeSub) {
        await this.prisma.subscription.update({
          where: { id: activeSub.id },
          data: {
            autoRenew: body.autoPayEnabled,
            cancelAtPeriodEnd: !body.autoPayEnabled,
          },
        });

        // Sync live native recurring PayPal subscription pause/resume when applicable
        if (
          this.appConfig.paypal.isConfigured &&
          activeSub.externalSubscriptionId?.startsWith('pp_sub_') &&
          !activeSub.externalSubscriptionId.startsWith('pp_sub_ord_') &&
          !activeSub.externalSubscriptionId.startsWith('pp_sub_sale_')
        ) {
          const ppSubId = activeSub.externalSubscriptionId.replace(/^pp_sub_/, '');
          if (body.autoPayEnabled) {
            await this.appConfig.paypal.activateSubscription(ppSubId).catch(() => {});
          } else {
            await this.appConfig.paypal.suspendSubscription(ppSubId).catch(() => {});
          }
        }
      }
    }

    await this.audit.log({
      actorId,
      organizationId,
      action: 'billing.payment_settings.updated',
      resourceType: 'Organization',
      resourceId: organizationId,
      metadata: { autoPayEnabled: patch.autoPayEnabled, billingEmailUpdated: body.billingEmail !== undefined },
    });

    return this.getPaymentSettings(organizationId);
  }

  /**
   * Initializes PCI-compliant card verification & vaulting via Orders v2 AUTHORIZE ($1.00)
   * with inline store_in_vault: ON_SUCCESS + SCA_WHEN_REQUIRED.
   * On approval, the card is vaulted (returning vault_id + Visa/Mastercard network_transaction_reference)
   * and the $1.00 authorization is IMMEDIATELY VOIDED ($0.00 settled).
   */
  async initAddPaymentMethod(organizationId: string, actorId: string, options?: { forButtons?: boolean }) {
    const reqId = `cb-pm-${organizationId.slice(-8)}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const customId = `cb_verify_${organizationId}_${Date.now().toString(36)}`;
    const order = await this.appConfig.paypal.createCardVerificationOrder(customId, reqId, {
      includeVaultAttributes: !options?.forButtons,
    });
    await this.audit.log({
      actorId,
      organizationId,
      action: 'billing.payment_method.init',
      resourceType: 'Organization',
      resourceId: organizationId,
      metadata: { mode: 'AUTH_VOID', forButtons: Boolean(options?.forButtons), orderId: order.id },
    });

    return {
      mode: 'AUTH_VOID' as const,
      setupTokenId: null,
      orderId: order.id,
      verificationNotice:
        'A temporary $1.00 bank authorization verifies and saves your card, then is voided immediately ($0.00 settled).',
    };
  }

  async confirmAddPaymentMethod(
    organizationId: string,
    actorId: string,
    body: { mode: 'VAULT_V3' | 'AUTH_VOID'; setupTokenId?: string; orderId?: string; setAsDefault?: boolean },
  ) {
    let meta: VerifiedCardMetadata;
    const reqId = `cb-pmc-${organizationId.slice(-8)}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

    if (body.mode === 'VAULT_V3') {
      if (!body.setupTokenId) {
        throw new AppError('VALIDATION_FAILED', 'setupTokenId is required.', HttpStatus.BAD_REQUEST);
      }
      meta = await this.appConfig.paypal.createVaultPaymentToken(body.setupTokenId, reqId);
    } else {
      if (!body.orderId) {
        throw new AppError('VALIDATION_FAILED', 'orderId is required.', HttpStatus.BAD_REQUEST);
      }
      meta = await this.appConfig.paypal.authorizeAndVoidCardOrder(body.orderId);
    }

    const saved = await this.saveVerifiedCardRecord(organizationId, actorId, meta, body.setAsDefault ?? true);

    // Link active subscription to the new default card
    if (saved.isDefault) {
      await this.prisma.subscription.updateMany({
        where: { organizationId, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
        data: { paymentMethodId: saved.id },
      });
    }

    await this.audit.log({
      actorId,
      organizationId,
      action: 'billing.payment_method.added',
      resourceType: 'PaymentMethod',
      resourceId: saved.id,
      metadata: { brand: saved.brand, last4: saved.last4, autoChargeReady: saved.autoChargeReady, mode: body.mode },
    });

    if (!this.appConfig.config.isTest) {
      const orgInfo = await this.prisma.organization.findUnique({
        where: { id: organizationId },
        include: { owner: { select: { email: true } } },
      });
      const recipient = orgInfo?.billingEmail || orgInfo?.owner?.email;
      if (orgInfo && recipient) {
        void this.emailService
          .sendPaymentMethodAddedEmail({
            to: recipient,
            organizationName: orgInfo.name,
            brand: saved.brand,
            last4: saved.last4,
            isDefault: saved.isDefault,
          })
          .catch(() => {});
      }
    }

    return {
      paymentMethod: this.sanitizePaymentMethod(saved),
      settledAmountCents: 0,
    };
  }

  async setDefaultPaymentMethod(organizationId: string, actorId: string, paymentMethodId: string) {
    const target = await this.prisma.paymentMethod.findFirst({
      where: { id: paymentMethodId, organizationId, status: 'ACTIVE' },
    });
    if (!target) {
      throw new AppError('NOT_FOUND', 'Payment method not found.', HttpStatus.NOT_FOUND);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.paymentMethod.updateMany({
        where: { organizationId, status: 'ACTIVE' },
        data: { isDefault: false },
      });
      const res = await tx.paymentMethod.update({
        where: { id: target.id },
        data: { isDefault: true },
      });
      await tx.subscription.updateMany({
        where: { organizationId, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
        data: { paymentMethodId: target.id },
      });
      return res;
    });

    await this.audit.log({
      actorId,
      organizationId,
      action: 'billing.payment_method.set_default',
      resourceType: 'PaymentMethod',
      resourceId: target.id,
      metadata: { brand: target.brand, last4: target.last4 },
    });

    return this.sanitizePaymentMethod(updated);
  }

  async removePaymentMethod(organizationId: string, actorId: string, paymentMethodId: string) {
    const target = await this.prisma.paymentMethod.findFirst({
      where: { id: paymentMethodId, organizationId, status: 'ACTIVE' },
    });
    if (!target) {
      throw new AppError('NOT_FOUND', 'Payment method not found.', HttpStatus.NOT_FOUND);
    }

    if (target.vaultTokenId && this.appConfig.paypal.isConfigured) {
      await this.appConfig.paypal.deleteVaultPaymentToken(target.vaultTokenId);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentMethod.update({
        where: { id: target.id },
        data: { status: 'REMOVED', isDefault: false, removedAt: new Date(), vaultTokenId: null, autoChargeReady: false },
      });
      if (target.isDefault) {
        const nextCard = await tx.paymentMethod.findFirst({
          where: { organizationId, status: 'ACTIVE', id: { not: target.id } },
          orderBy: { createdAt: 'desc' },
        });
        if (nextCard) {
          await tx.paymentMethod.update({ where: { id: nextCard.id }, data: { isDefault: true } });
        }
      }
    });

    await this.audit.log({
      actorId,
      organizationId,
      action: 'billing.payment_method.removed',
      resourceType: 'PaymentMethod',
      resourceId: target.id,
      metadata: { brand: target.brand, last4: target.last4 },
    });

    return { removed: true, id: target.id };
  }

  /**
   * 1-click charge + automatic recurring enrollment using an organization's saved vaulted card.
   */
  async chargeWithSavedCard(params: {
    organizationId: string;
    actorId: string;
    planCode: string;
    interval: PayPalBillingInterval;
    paymentMethodId?: string;
  }) {
    const pm = await this.prisma.paymentMethod.findFirst({
      where: {
        organizationId: params.organizationId,
        status: 'ACTIVE',
        ...(params.paymentMethodId ? { id: params.paymentMethodId } : { isDefault: true }),
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    if (!pm || !pm.vaultTokenId) {
      throw new AppError(
        'CONFLICT',
        'No tokenized auto-charge card is saved yet. Use Automatic Recurring Checkout below to enroll your card.',
        HttpStatus.CONFLICT,
      );
    }

    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: params.planCode } });
    if (!plan || !plan.isActive) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }
    const { amountCents: resolvedAmountCents } = await this.resolveEffectivePlanPriceCents(
      params.organizationId,
      plan,
      params.interval,
    );
    if (!resolvedAmountCents || resolvedAmountCents <= 0) {
      throw new AppError('VALIDATION_FAILED', 'Invalid plan amount for this interval.', HttpStatus.BAD_REQUEST);
    }

    const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const customId = buildCloudbaseTxRef(params.organizationId, plan.code, params.interval, nonce);
    const idempotencyKey = `cb-saved-${params.organizationId.slice(-8)}-${plan.code}-${nonce}`;

    const webUrl = this.appConfig.config.webPublicUrl.replace(/\/$/, '');
    const charged = await this.appConfig.paypal.chargeVaultedPaymentToken({
      vaultTokenId: pm.vaultTokenId,
      amountCents: resolvedAmountCents,
      description: `Database Orbit ${plan.name} (${params.interval} USD)`,
      customId,
      idempotencyKey,
      isSubsequentRenewal: true,
      returnUrl: `${webUrl}/dashboard/billing?provider=paypal_order&status=approved`,
      cancelUrl: `${webUrl}/dashboard/billing?provider=paypal_order&status=cancelled`,
      previousNetworkTransaction: pm.networkTxId
        ? { id: pm.networkTxId, network: pm.networkTxNetwork, date: pm.networkTxDate }
        : undefined,
    });
    if (charged.status === 'PAYER_ACTION_REQUIRED') {
      if (charged.payerActionUrl) {
        return {
          verified: false,
          requiresAction: true,
          orderId: charged.orderId,
          payerActionUrl: charged.payerActionUrl,
          amountCents: resolvedAmountCents,
          currency: 'USD',
        };
      }
      throw new AppError(
        'PAYMENT_REQUIRED',
        'Your card issuer requires 3D Secure verification for this payment. Click "Use New Card" above to complete verification.',
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    if (charged.status !== 'COMPLETED') {
      throw new AppError('PAYMENT_REQUIRED', `Card payment was declined (status: ${charged.status}).`, HttpStatus.PAYMENT_REQUIRED);
    }

    if (charged.networkTxId && !pm.networkTxId) {
      await this.prisma.paymentMethod
        .update({
          where: { id: pm.id },
          data: {
            networkTxId: charged.networkTxId,
            networkTxNetwork: charged.networkTxNetwork ?? pm.networkTxNetwork,
            networkTxDate: charged.networkTxDate ?? pm.networkTxDate,
          },
        })
        .catch(() => {});
    }

    const result = await this.applyVerifiedPayPalSale({
      organizationId: params.organizationId,
      planCode: plan.code,
      interval: params.interval,
      paypalSubscriptionId: `ord_${charged.orderId}`,
      saleId: charged.captureId,
      customId,
      amountCents: charged.amountCents,
      currency: 'USD',
      paidAt: charged.paidAt,
      paymentMethodId: pm.id,
    });

    return {
      verified: true,
      orderId: charged.orderId,
      captureId: charged.captureId,
      amountCents: charged.amountCents,
      currency: 'USD',
      cardBrand: pm.brand,
      cardLastDigits: pm.last4,
      autoRenew: true,
      nextBillingTime: result.subscription.currentPeriodEnd,
      subscription: result.subscription,
    };
  }

  /**
   * Loads normalized, tenant-checked invoice data for viewing, PDF rendering, or emailing.
   */
  async getInvoiceDetail(invoiceId: string, organizationId?: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        organization: {
          include: {
            owner: { select: { name: true, email: true } },
          },
        },
        subscription: {
          include: { plan: true },
        },
        payments: {
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
    });
    if (!invoice || (organizationId && invoice.organizationId !== organizationId)) {
      throw new AppError('NOT_FOUND', 'Invoice not found.', HttpStatus.NOT_FOUND);
    }
    return invoice;
  }

  async renderInvoicePdf(invoiceId: string, organizationId?: string): Promise<{ buffer: Buffer; filename: string; invoiceNumber: string }> {
    const inv = await this.getInvoiceDetail(invoiceId, organizationId);
    const invoiceNumber = inv.number || `CB-INV-${inv.id.slice(-8).toUpperCase()}`;
    const plan = inv.subscription?.plan;
    const rawInterval = inv.subscription?.interval;
    const interval =
      rawInterval === 'DAILY'
        ? 'Daily'
        : rawInterval === 'WEEKLY'
          ? 'Weekly'
          : rawInterval === 'ANNUAL'
            ? 'Annual'
            : 'Monthly';
    const entitlements = (plan?.entitlements as { maxDatabaseInstances?: number | null; includedStorageGb?: number | null; includedTransferGb?: number | null } | null) ?? null;

    const entParts: string[] = [];
    if (entitlements?.maxDatabaseInstances != null) entParts.push(`Up to ${entitlements.maxDatabaseInstances} database instance(s)`);
    if (entitlements?.includedStorageGb != null) entParts.push(`${entitlements.includedStorageGb} GB storage`);
    if (entitlements?.includedTransferGb != null) entParts.push(`${entitlements.includedTransferGb} GB transfer`);

    let lineDescription = plan
      ? `Database Orbit ${plan.name} Plan (${interval} Subscription)`
      : 'Database Orbit Infrastructure Subscription';
    let lineSubtext =
      entParts.length > 0 ? entParts.join(' · ') : 'Cloud VPS & infrastructure services';

    if (!plan) {
      const ledgerEntry = await this.prisma.billingLedgerEntry.findFirst({
        where: { referenceType: 'Invoice', referenceId: inv.id },
        orderBy: { createdAt: 'desc' },
      });
      if (ledgerEntry?.description) {
        const [descPart, ...rest] = ledgerEntry.description.split(' — ');
        lineDescription = descPart || lineDescription;
        if (rest.length > 0) lineSubtext = rest.join(' — ');
      }
    }

    const lineItems: InvoicePdfLineItem[] = [
      {
        description: lineDescription,
        subtext: lineSubtext,
        quantity: 1,
        unitPriceCents: inv.amountDueCents,
        amountCents: inv.amountDueCents,
      },
    ];

    const latestPayment = inv.payments[0];
    const pdfData: InvoicePdfData = {
      invoiceId: inv.id,
      invoiceNumber,
      status: inv.status,
      currency: inv.currency || 'USD',
      issuedAt: inv.issuedAt ?? inv.createdAt,
      paidAt: inv.paidAt,
      periodStart: inv.periodStart,
      periodEnd: inv.periodEnd,
      amountDueCents: inv.amountDueCents,
      amountPaidCents: inv.amountPaidCents,
      organization: {
        id: inv.organization.id,
        name: inv.organization.name,
        slug: inv.organization.slug,
        billingEmail: inv.organization.billingEmail ?? inv.organization.owner?.email ?? null,
      },
      billingContact: {
        name: inv.organization.owner?.name ?? null,
        email: inv.organization.owner?.email ?? null,
      },
      planName: plan?.name ?? null,
      billingInterval: inv.subscription?.interval ?? null,
      paymentReference: latestPayment?.externalTransactionId || latestPayment?.txRef || inv.externalInvoiceId || inv.id,
      paymentMethodLabel: 'Encrypted Card Payment (USD)',
      lineItems,
    };

    const buffer = await this.invoicePdf.generateInvoicePdf(pdfData);
    const safeFilename = `DatabaseOrbit-Invoice-${invoiceNumber.replace(/[^A-Za-z0-9_-]/g, '')}.pdf`;
    return { buffer, filename: safeFilename, invoiceNumber };
  }

  async sendInvoiceByEmail(
    invoiceId: string,
    options: { organizationId?: string; toEmail?: string; actorId?: string } = {},
  ) {
    const inv = await this.getInvoiceDetail(invoiceId, options.organizationId);
    const recipient = (
      options.toEmail?.trim() ||
      inv.organization.billingEmail?.trim() ||
      inv.organization.owner?.email ||
      ''
    ).trim();

    if (!recipient || !recipient.includes('@')) {
      throw new AppError('VALIDATION_FAILED', 'No valid billing email address found for this organization.', HttpStatus.BAD_REQUEST);
    }

    const { buffer, filename, invoiceNumber } = await this.renderInvoicePdf(invoiceId, options.organizationId);
    const fmtUsd = (c: number) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const fmtDate = (d: Date | null | undefined) =>
      d ? new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: '2-digit', timeZone: 'UTC' }) : '—';

    const periodLabel =
      inv.periodStart && inv.periodEnd ? `${fmtDate(inv.periodStart)} – ${fmtDate(inv.periodEnd)}` : fmtDate(inv.issuedAt ?? inv.createdAt);
    const rawInt = inv.subscription?.interval;
    const intLabel = rawInt === 'DAILY' ? 'Daily' : rawInt === 'WEEKLY' ? 'Weekly' : rawInt === 'ANNUAL' ? 'Annual' : 'Monthly';
    const planLabel = inv.subscription?.plan?.name
      ? `Database Orbit ${inv.subscription.plan.name} (${intLabel})`
      : 'Database Orbit Infrastructure Plan';

    const webUrl = this.appConfig.config.webPublicUrl.replace(/\/$/, '');
    const template = this.emailService.buildInvoiceEmailTemplate({
      invoiceNumber,
      organizationName: inv.organization.name,
      planName: planLabel,
      amountPaidFormatted: fmtUsd(inv.amountPaidCents || inv.amountDueCents),
      issuedDate: fmtDate(inv.issuedAt ?? inv.createdAt),
      periodLabel,
      status: inv.status,
      invoicesUrl: `${webUrl}/dashboard/invoices`,
    });

    const result = await this.emailService.send({
      to: recipient,
      channel: 'billing',
      subject: template.subject,
      html: template.html,
      text: template.text,
      attachments: [{ filename, content: buffer, contentType: 'application/pdf' }],
    });

    await this.audit.log({
      actorId: options.actorId,
      actorType: options.actorId ? 'USER' : 'SYSTEM',
      organizationId: inv.organizationId,
      action: result.sent ? 'billing.invoice.emailed' : 'billing.invoice.email_not_sent',
      resourceType: 'Invoice',
      resourceId: inv.id,
      metadata: { invoiceNumber, recipient, provider: result.provider, sent: result.sent, configured: result.configured },
    });

    if (result.sent) {
      await this.notifications.create({
        organizationId: inv.organizationId,
        type: 'billing.invoice_sent',
        title: `Invoice #${invoiceNumber} sent`,
        body: `Your PDF invoice was emailed to ${recipient}.`,
        metadata: { invoiceId: inv.id, invoiceNumber, recipient },
        sendEmail: false,
      });
    }

    return { ...result, invoiceNumber, filename };
  }

  /**
   * Verified Flutterwave v3 webhook handler.
   * Validates `verif-hash` in constant time, deduplicates via WebhookEvent(source: 'FLUTTERWAVE', eventId),
   * and records USD subscriptions, invoices, payments and ledger entries idempotently.
   */
  async processFlutterwaveWebhook(payload: FlutterwaveWebhookPayload, verifHash: string | undefined) {
    this.appConfig.flutterwave.verifyWebhookSignature(verifHash);
    const effect = interpretFlutterwaveEvent(payload);

    if (effect.type === 'IGNORED') {
      return { received: true, duplicate: false, ignored: true };
    }

    const existing = await this.prisma.webhookEvent.findUnique({
      where: { source_eventId: { source: 'FLUTTERWAVE', eventId: effect.eventId } },
    });
    if (existing && (existing.status === 'PROCESSED' || existing.status === 'IGNORED')) {
      return { received: true, duplicate: true };
    }

    const record =
      existing ??
      (await this.prisma.webhookEvent.create({
        data: {
          source: 'FLUTTERWAVE',
          eventId: effect.eventId,
          type: payload.event ?? payload['event.type'] ?? effect.type,
          payload: payload as never,
          status: 'RECEIVED',
          attempts: 1,
        },
      }));

    try {
      if (effect.type === 'CHARGE_SUCCEEDED') {
        let verifiedAmountCents = effect.amountCents;
        let verifiedCurrency = effect.currency;
        let verifiedTxRef = effect.txRef;
        let verifiedMeta: Record<string, unknown> = {};

        // Defense-in-depth: re-verify transaction directly with Flutterwave v3 API when not in isolated unit test
        if (this.appConfig.flutterwave.isConfigured && !this.appConfig.config.isTest && effect.transactionId) {
          const verified = await this.appConfig.flutterwave.verifyTransaction(effect.transactionId);
          if (verified.status !== 'successful') {
            throw new AppError('PAYMENT_REQUIRED', `Flutterwave verification status is ${verified.status}.`, HttpStatus.BAD_REQUEST);
          }
          verifiedAmountCents = verified.amountCents;
          verifiedCurrency = verified.currency;
          verifiedTxRef = verified.txRef || effect.txRef;
          verifiedMeta = verified.meta;
        }

        if (verifiedCurrency !== 'USD') {
          throw new AppError('VALIDATION_FAILED', `Expected USD payment, received ${verifiedCurrency}.`, HttpStatus.BAD_REQUEST);
        }

        const parsedRef = parseCloudbaseTxRef(verifiedTxRef);
        const organizationId = (verifiedMeta.organizationId as string | undefined) ?? effect.organizationId ?? parsedRef.organizationId;
        const planCode = (verifiedMeta.planCode as string | undefined) ?? effect.planCode ?? parsedRef.planCode;
        const rawFlwInterval =
          (verifiedMeta.interval as string | undefined) ?? effect.interval ?? parsedRef.interval ?? 'MONTHLY';
        const interval: 'MONTHLY' | 'ANNUAL' = rawFlwInterval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';

        if (organizationId && planCode) {
          await this.applyVerifiedFlutterwaveCharge({
            organizationId,
            planCode,
            interval,
            transactionId: effect.transactionId,
            txRef: verifiedTxRef,
            amountCents: verifiedAmountCents,
            currency: 'USD',
            paidAt: effect.paidAt,
          });
        }
      } else if (effect.type === 'CHARGE_FAILED') {
        if (effect.organizationId) {
          const sub = await this.prisma.subscription.findFirst({
            where: { organizationId: effect.organizationId, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
            orderBy: { createdAt: 'desc' },
          });
          await this.prisma.payment.create({
            data: {
              organizationId: effect.organizationId,
              paymentProvider: 'FLUTTERWAVE',
              externalTransactionId: effect.transactionId ? `flw_tx_${effect.transactionId}` : null,
              txRef: effect.txRef || null,
              amountCents: effect.amountCents,
              currency: effect.currency || 'USD',
              status: 'FAILED',
              failureCode: 'flutterwave_charge_failed',
              failureMessage: effect.reason,
            },
          });
          if (sub) {
            const attempts = sub.paymentRetryCount + 1;
            const action = dunningAction(attempts);
            await this.prisma.subscription.update({
              where: { id: sub.id },
              data: {
                status: action === 'SUSPEND' ? 'UNPAID' : 'PAST_DUE',
                pastDueSince: sub.pastDueSince ?? new Date(),
                paymentRetryCount: attempts,
              },
            });
          }
          await this.notifications.create({
            organizationId: effect.organizationId,
            type: 'billing.payment_failed',
            title: 'Flutterwave payment failed',
            body: 'Your USD subscription charge could not be completed. Please retry payment in Billing.',
            metadata: { txRef: effect.txRef, transactionId: effect.transactionId },
          });
        }
      } else if (effect.type === 'SUBSCRIPTION_CANCELED') {
        if (effect.subscriptionId) {
          await this.prisma.subscription.updateMany({
            where: { externalSubscriptionId: `flw_sub_${effect.subscriptionId}` },
            data: { status: 'CANCELED', canceledAt: effect.canceledAt, cancelAtPeriodEnd: false },
          });
        }
      }

      await this.prisma.webhookEvent.update({
        where: { id: record.id },
        data: { status: 'PROCESSED', processedAt: new Date() },
      });

      await this.audit.log({
        actorType: 'SYSTEM',
        action: `billing.webhook.flutterwave.${effect.type.toLowerCase()}`,
        resourceType: 'WebhookEvent',
        resourceId: record.id,
        metadata: { eventId: effect.eventId },
      });

      return { received: true, duplicate: false };
    } catch (err) {
      await this.prisma.webhookEvent.update({
        where: { id: record.id },
        data: { status: 'FAILED', error: (err as Error).message },
      });
      throw err;
    }
  }

  /**
   * Server-side verification invoked when Flutterwave redirects back to /dashboard/billing.
   * Never trusts redirect query parameters — verifies directly with Flutterwave /v3/transactions/:id/verify.
   */
  async verifyAndApplyFlutterwaveTransaction(organizationId: string, transactionId: string, expectedTxRef?: string) {
    if (!transactionId) {
      throw new AppError('VALIDATION_FAILED', 'transactionId is required.', HttpStatus.BAD_REQUEST);
    }
    const verified = await this.appConfig.flutterwave.verifyTransaction(transactionId);
    if (verified.status !== 'successful') {
      throw new AppError('PAYMENT_REQUIRED', `Transaction is not successful (status: ${verified.status}).`, HttpStatus.PAYMENT_REQUIRED);
    }
    if (verified.currency !== 'USD') {
      throw new AppError('VALIDATION_FAILED', `Expected USD payment, received ${verified.currency}.`, HttpStatus.BAD_REQUEST);
    }
    if (expectedTxRef && verified.txRef !== expectedTxRef) {
      throw new AppError('FORBIDDEN', 'Transaction reference mismatch.', HttpStatus.FORBIDDEN);
    }

    const parsedRef = parseCloudbaseTxRef(verified.txRef);
    const metaOrgId = (verified.meta.organizationId as string | undefined) ?? parsedRef.organizationId;
    if (metaOrgId !== organizationId) {
      throw new AppError('FORBIDDEN', 'Transaction does not belong to the active organization.', HttpStatus.FORBIDDEN);
    }
    const planCode = (verified.meta.planCode as string | undefined) ?? parsedRef.planCode;
    const rawFlwInterval = (verified.meta.interval as string | undefined) ?? parsedRef.interval ?? 'MONTHLY';
    const interval: 'MONTHLY' | 'ANNUAL' = rawFlwInterval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
    if (!planCode) {
      throw new AppError('VALIDATION_FAILED', 'Unable to determine subscription plan from verified transaction.', HttpStatus.BAD_REQUEST);
    }

    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: planCode } });
    if (!plan || !plan.isActive || plan.monthlyPriceCents === null) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }
    const expectedPrice = priceForInterval(
      {
        monthlyPriceCents: plan.monthlyPriceCents,
        annualDiscountPercent: Number(plan.annualDiscountPercent),
        isCustomPricing: plan.isCustomPricing,
      },
      interval,
    );
    if (expectedPrice.amountCents !== null && verified.amountCents < expectedPrice.amountCents) {
      throw new AppError('PAYMENT_REQUIRED', 'Paid amount is less than the required plan price.', HttpStatus.PAYMENT_REQUIRED);
    }

    const result = await this.applyVerifiedFlutterwaveCharge({
      organizationId,
      planCode,
      interval,
      transactionId: verified.id,
      txRef: verified.txRef,
      amountCents: verified.amountCents,
      currency: 'USD',
      paidAt: verified.createdAt,
    });

    return {
      verified: true,
      transactionId: verified.id,
      txRef: verified.txRef,
      amountCents: verified.amountCents,
      currency: 'USD',
      subscription: result.subscription,
    };
  }

  private async applyVerifiedFlutterwaveCharge(params: {
    organizationId: string;
    planCode: string;
    interval: 'MONTHLY' | 'ANNUAL';
    transactionId: string;
    txRef: string;
    amountCents: number;
    currency: string;
    paidAt: Date;
  }) {
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: params.planCode } });
    if (!plan) {
      throw new AppError('NOT_FOUND', `Plan ${params.planCode} not found.`, HttpStatus.NOT_FOUND);
    }

    const periodStart = params.paidAt;
    const periodEnd = new Date(
      periodStart.getTime() + (params.interval === 'ANNUAL' ? 365 : 30) * 24 * 60 * 60 * 1000,
    );

    const existingSub = await this.prisma.subscription.findFirst({
      where: { organizationId: params.organizationId },
      orderBy: { updatedAt: 'desc' },
    });

    const subscription = existingSub
      ? await this.prisma.subscription.update({
          where: { id: existingSub.id },
          data: {
            planId: plan.id,
            status: 'ACTIVE',
            interval: params.interval,
            paymentProvider: 'FLUTTERWAVE',
            externalSubscriptionId: existingSub.externalSubscriptionId ?? `flw_org_${params.organizationId}`,
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
            cancelAtPeriodEnd: false,
            canceledAt: null,
            pastDueSince: null,
            paymentRetryCount: 0,
          },
        })
      : await this.prisma.subscription.create({
          data: {
            organizationId: params.organizationId,
            planId: plan.id,
            status: 'ACTIVE',
            interval: params.interval,
            paymentProvider: 'FLUTTERWAVE',
            externalSubscriptionId: `flw_org_${params.organizationId}`,
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
          },
        });

    const externalInvoiceId = `flw_inv_${params.transactionId}`;
    const invoiceNumber = `CB-FLW-${params.transactionId.slice(-8).toUpperCase()}`;

    const invoice = await this.prisma.invoice.upsert({
      where: { externalInvoiceId },
      update: {
        status: 'PAID',
        amountPaidCents: params.amountCents,
        paidAt: params.paidAt,
      },
      create: {
        organizationId: params.organizationId,
        subscriptionId: subscription.id,
        externalInvoiceId,
        number: invoiceNumber,
        status: 'PAID',
        amountDueCents: params.amountCents,
        amountPaidCents: params.amountCents,
        currency: 'USD',
        periodStart,
        periodEnd,
        issuedAt: params.paidAt,
        paidAt: params.paidAt,
      },
    });

    const externalTransactionId = `flw_tx_${params.transactionId}`;
    await this.prisma.payment.upsert({
      where: { externalTransactionId },
      update: {
        status: 'SUCCEEDED',
        amountCents: params.amountCents,
        paidAt: params.paidAt,
      },
      create: {
        organizationId: params.organizationId,
        invoiceId: invoice.id,
        paymentProvider: 'FLUTTERWAVE',
        externalTransactionId,
        txRef: params.txRef || null,
        amountCents: params.amountCents,
        currency: 'USD',
        status: 'SUCCEEDED',
        paidAt: params.paidAt,
      },
    });

    const key = ledgerKey('flutterwave-charge-paid', params.transactionId);
    await this.prisma.billingLedgerEntry.upsert({
      where: { idempotencyKey: key },
      update: {},
      create: {
        organizationId: params.organizationId,
        type: 'SUBSCRIPTION_CHARGE',
        amountCents: params.amountCents,
        currency: 'USD',
        description: `Flutterwave USD subscription payment (${plan.name} · ${params.interval})`,
        referenceType: 'Invoice',
        referenceId: invoice.id,
        idempotencyKey: key,
        isFinal: true,
      },
    });

    return { subscription, invoice };
  }

  /** Idempotent event processor: duplicate Stripe event IDs are safely ignored. */
  async applyVerifiedEvent(event: StripeEventLike): Promise<{ received: true; duplicate: boolean }> {
    const existing = await this.prisma.webhookEvent.findUnique({
      where: { source_eventId: { source: 'STRIPE', eventId: event.id } },
    });
    if (existing && (existing.status === 'PROCESSED' || existing.status === 'IGNORED')) {
      return { received: true, duplicate: true };
    }

    const record =
      existing ??
      (await this.prisma.webhookEvent.create({
        data: {
          source: 'STRIPE',
          eventId: event.id,
          type: event.type,
          payload: event as never,
          status: 'RECEIVED',
          attempts: 1,
        },
      }));

    try {
      const effects = interpretStripeEvent(event);
      let ignoredOnly = true;

      for (const effect of effects) {
        if (effect.type === 'IGNORED') continue;
        ignoredOnly = false;

        if (effect.type === 'CHECKOUT_COMPLETED') {
          if (effect.organizationId && effect.stripeCustomerId) {
            await this.prisma.organization.updateMany({
              where: { id: effect.organizationId },
              data: { stripeCustomerId: effect.stripeCustomerId },
            });
          }
          if (effect.organizationId && effect.planCode && effect.stripeSubscriptionId) {
            const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: effect.planCode } });
            if (plan) {
              await this.prisma.subscription.upsert({
                where: { stripeSubscriptionId: effect.stripeSubscriptionId },
                update: {
                  planId: plan.id,
                  interval: effect.interval ?? 'MONTHLY',
                  stripeCustomerId: effect.stripeCustomerId ?? null,
                  status: effect.paymentStatus === 'paid' ? 'ACTIVE' : 'INCOMPLETE',
                },
                create: {
                  organizationId: effect.organizationId,
                  planId: plan.id,
                  stripeSubscriptionId: effect.stripeSubscriptionId,
                  stripeCustomerId: effect.stripeCustomerId ?? null,
                  interval: effect.interval ?? 'MONTHLY',
                  status: effect.paymentStatus === 'paid' ? 'ACTIVE' : 'INCOMPLETE',
                },
              });
            }
          }
        } else if (effect.type === 'SUBSCRIPTION_SYNC') {
          const org = await this.resolveOrg(effect.organizationId, effect.stripeCustomerId);
          if (!org) continue;
          const plan = await this.resolvePlan(effect.planCode, effect.priceId);
          if (!plan) continue;
          await this.prisma.subscription.upsert({
            where: { stripeSubscriptionId: effect.stripeSubscriptionId },
            update: {
              planId: plan.id,
              status: effect.status,
              interval: effect.interval ?? 'MONTHLY',
              cancelAtPeriodEnd: effect.cancelAtPeriodEnd,
              currentPeriodStart: effect.currentPeriodStart ?? null,
              currentPeriodEnd: effect.currentPeriodEnd ?? null,
              ...(effect.status === 'ACTIVE' ? { pastDueSince: null, paymentRetryCount: 0 } : {}),
            },
            create: {
              organizationId: org.id,
              planId: plan.id,
              stripeSubscriptionId: effect.stripeSubscriptionId,
              stripeCustomerId: effect.stripeCustomerId ?? org.stripeCustomerId ?? null,
              status: effect.status,
              interval: effect.interval ?? 'MONTHLY',
              cancelAtPeriodEnd: effect.cancelAtPeriodEnd,
              currentPeriodStart: effect.currentPeriodStart ?? null,
              currentPeriodEnd: effect.currentPeriodEnd ?? null,
            },
          });
        } else if (effect.type === 'SUBSCRIPTION_CANCELED') {
          await this.prisma.subscription.updateMany({
            where: { stripeSubscriptionId: effect.stripeSubscriptionId },
            data: { status: 'CANCELED', canceledAt: effect.canceledAt, cancelAtPeriodEnd: false },
          });
        } else if (effect.type === 'INVOICE_UPSERT' || effect.type === 'INVOICE_PAID' || effect.type === 'INVOICE_PAYMENT_FAILED') {
          const org = await this.resolveOrg(undefined, effect.stripeCustomerId);
          if (!org) continue;
          const sub = effect.stripeSubscriptionId
            ? await this.prisma.subscription.findUnique({ where: { stripeSubscriptionId: effect.stripeSubscriptionId } })
            : null;

          const invoice = await this.prisma.invoice.upsert({
            where: { stripeInvoiceId: effect.stripeInvoiceId },
            update: {
              status: effect.status,
              amountDueCents: effect.amountDueCents,
              amountPaidCents: effect.amountPaidCents,
              hostedInvoiceUrl: effect.hostedInvoiceUrl ?? null,
              pdfUrl: effect.pdfUrl ?? null,
              paidAt: effect.paidAt ?? null,
            },
            create: {
              organizationId: org.id,
              subscriptionId: sub?.id ?? null,
              stripeInvoiceId: effect.stripeInvoiceId,
              number: effect.number ?? null,
              status: effect.status,
              amountDueCents: effect.amountDueCents,
              amountPaidCents: effect.amountPaidCents,
              currency: effect.currency,
              periodStart: effect.periodStart ?? null,
              periodEnd: effect.periodEnd ?? null,
              hostedInvoiceUrl: effect.hostedInvoiceUrl ?? null,
              pdfUrl: effect.pdfUrl ?? null,
              issuedAt: new Date(),
              paidAt: effect.paidAt ?? null,
            },
          });

          if (effect.type === 'INVOICE_PAID') {
            if (effect.paymentIntentId) {
              await this.prisma.payment.upsert({
                where: { stripePaymentIntentId: effect.paymentIntentId },
                update: { status: 'SUCCEEDED', amountCents: effect.amountPaidCents, paidAt: effect.paidAt ?? new Date() },
                create: {
                  organizationId: org.id,
                  invoiceId: invoice.id,
                  stripePaymentIntentId: effect.paymentIntentId,
                  amountCents: effect.amountPaidCents,
                  currency: effect.currency,
                  status: 'SUCCEEDED',
                  paidAt: effect.paidAt ?? new Date(),
                },
              });
            }
            const key = ledgerKey('stripe-invoice-paid', effect.stripeInvoiceId);
            await this.prisma.billingLedgerEntry.upsert({
              where: { idempotencyKey: key },
              update: {},
              create: {
                organizationId: org.id,
                type: 'SUBSCRIPTION_CHARGE',
                amountCents: effect.amountPaidCents,
                currency: effect.currency,
                description: `Subscription invoice ${effect.number ?? effect.stripeInvoiceId} paid`,
                referenceType: 'Invoice',
                referenceId: invoice.id,
                idempotencyKey: key,
                isFinal: true,
              },
            });
            if (sub) {
              await this.prisma.subscription.update({
                where: { id: sub.id },
                data: { status: 'ACTIVE', pastDueSince: null, paymentRetryCount: 0 },
              });
            }
          } else if (effect.type === 'INVOICE_PAYMENT_FAILED') {
            await this.prisma.payment.create({
              data: {
                organizationId: org.id,
                invoiceId: invoice.id,
                stripePaymentIntentId: effect.paymentIntentId ?? null,
                amountCents: effect.amountDueCents,
                currency: effect.currency,
                status: 'FAILED',
                failureCode: effect.failureCode ?? 'payment_failed',
                failureMessage: effect.failureMessage ?? 'Payment failed.',
              },
            });
            const attempts = effect.attemptCount ?? 1;
            const action = dunningAction(attempts);
            if (sub) {
              await this.prisma.subscription.update({
                where: { id: sub.id },
                data: {
                  status: action === 'SUSPEND' ? 'UNPAID' : 'PAST_DUE',
                  pastDueSince: sub.pastDueSince ?? new Date(),
                  paymentRetryCount: attempts,
                },
              });
            }
            await this.notifications.create({
              organizationId: org.id,
              type: 'billing.payment_failed',
              title: 'Subscription payment failed',
              body: `Payment attempt ${attempts} for invoice ${effect.number ?? effect.stripeInvoiceId} failed. Please update your payment method in Billing.`,
              metadata: { invoiceId: invoice.id, attemptCount: attempts },
            });
          }
        } else if (effect.type === 'CHARGE_REFUNDED') {
          if (effect.paymentIntentId) {
            const payment = await this.prisma.payment.findUnique({ where: { stripePaymentIntentId: effect.paymentIntentId } });
            if (payment) {
              await this.prisma.payment.update({
                where: { id: payment.id },
                data: {
                  refundedCents: effect.amountRefundedCents,
                  status: effect.fullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
                },
              });
              const key = ledgerKey('stripe-refund', effect.chargeId, effect.amountRefundedCents);
              await this.prisma.billingLedgerEntry.upsert({
                where: { idempotencyKey: key },
                update: {},
                create: {
                  organizationId: payment.organizationId,
                  type: 'REFUND',
                  amountCents: -Math.abs(effect.amountRefundedCents),
                  currency: payment.currency,
                  description: `Refund for charge ${effect.chargeId}`,
                  referenceType: 'Payment',
                  referenceId: payment.id,
                  idempotencyKey: key,
                  isFinal: true,
                },
              });
            }
          }
        }
      }

      await this.prisma.webhookEvent.update({
        where: { id: record.id },
        data: { status: ignoredOnly ? 'IGNORED' : 'PROCESSED', processedAt: new Date() },
      });

      await this.audit.log({
        actorType: 'SYSTEM',
        action: `billing.webhook.${event.type}`,
        resourceType: 'WebhookEvent',
        resourceId: record.id,
        metadata: { stripeEventId: event.id },
      });

      return { received: true, duplicate: false };
    } catch (err) {
      await this.prisma.webhookEvent.update({
        where: { id: record.id },
        data: { status: 'FAILED', error: (err as Error).message },
      });
      throw err;
    }
  }

  private async resolveOrg(orgId?: string, stripeCustomerId?: string) {
    if (orgId) {
      const byId = await this.prisma.organization.findUnique({ where: { id: orgId } });
      if (byId) return byId;
    }
    if (stripeCustomerId) {
      return this.prisma.organization.findUnique({ where: { stripeCustomerId } });
    }
    return null;
  }

  private async resolvePlan(planCode?: string, priceId?: string) {
    if (planCode) {
      const p = await this.prisma.subscriptionPlan.findUnique({ where: { code: planCode } });
      if (p) return p;
    }
    if (priceId) {
      return this.prisma.subscriptionPlan.findFirst({
        where: { OR: [{ stripeMonthlyPriceId: priceId }, { stripeAnnualPriceId: priceId }] },
      });
    }
    return this.prisma.subscriptionPlan.findFirst({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });
  }
}
