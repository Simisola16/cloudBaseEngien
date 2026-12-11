import { HttpStatus, Injectable } from '@nestjs/common';
import {
  dunningAction,
  interpretFlutterwaveEvent,
  interpretStripeEvent,
  ledgerKey,
  parseCloudbaseTxRef,
  priceForInterval,
  type FlutterwaveWebhookPayload,
  type StripeEventLike,
} from '@cloudbase/billing';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AppError } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async processStripeWebhook(rawBody: Buffer | string, signature: string | undefined) {
    const event = this.appConfig.stripe.constructEvent(rawBody, signature);
    return this.applyVerifiedEvent(event as unknown as StripeEventLike);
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
        const interval =
          (verifiedMeta.interval as 'MONTHLY' | 'ANNUAL' | undefined) ?? effect.interval ?? parsedRef.interval ?? 'MONTHLY';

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
    const interval = (verified.meta.interval as 'MONTHLY' | 'ANNUAL' | undefined) ?? parsedRef.interval ?? 'MONTHLY';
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
      orderBy: { createdAt: 'desc' },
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
