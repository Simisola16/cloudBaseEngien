import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import {
  billingIntervalDurationMs,
  buildCloudbaseTxRef,
  dunningAction,
  ledgerKey,
  priceForInterval,
  type PayPalBillingInterval,
} from '@cloudbase/billing';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BillingService } from './billing.service';
import { VpsService } from '../vps/vps.service';
import { logger } from '../telemetry';

const RENEWAL_CHECK_INTERVAL_MS = 2 * 60 * 1000;

/**
 * Automated Recurring Billing & Reconciliation Engine.
 *
 * Operates two complementary, idempotent automatic charging rails:
 * 1. Vaulted Payment Method Tokens (off-session merchant-initiated Orders v2 charges) for saved cards
 *    on DAILY ($1/day), WEEKLY ($2/week), MONTHLY, and ANNUAL subscriptions.
 * 2. Native PayPal Recurring Subscriptions reconciliation (GET /v1/billing/subscriptions/:id) so
 *    automatic PayPal daily/weekly/monthly renewals stay synced even if a webhook is delayed.
 */
@Injectable()
export class AutoBillingService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly billingService: BillingService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly vpsService?: VpsService,
  ) {}

  onModuleInit() {
    if (this.appConfig.config.isTest) return;
    // Run an initial reconciliation pass 30s after startup, then every 5 minutes
    const startup = setTimeout(() => {
      void this.runRenewalCycle().catch((err) => {
        logger.warn({ err: (err as Error).message }, 'Initial auto-billing cycle failed');
      });
    }, 30_000);
    startup.unref();

    this.timer = setInterval(() => {
      void this.runRenewalCycle().catch((err) => {
        logger.warn({ err: (err as Error).message }, 'Scheduled auto-billing cycle failed');
      });
    }, RENEWAL_CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runRenewalCycle(organizationId?: string): Promise<{
    checked: number;
    renewedVault: number;
    syncedPayPal: number;
    failed: number;
  }> {
    if (this.running || !this.appConfig.paypal.isConfigured) {
      return { checked: 0, renewedVault: 0, syncedPayPal: 0, failed: 0 };
    }
    this.running = true;
    const summary = { checked: 0, renewedVault: 0, syncedPayPal: 0, failed: 0 };
    const now = new Date();

    try {
      // Expire completed admin-assigned Free Trials cleanly with zero invoice or card charge
      const expiredTrials = await this.prisma.subscription.findMany({
        where: {
          ...(organizationId ? { organizationId } : {}),
          status: 'TRIALING',
          paymentProvider: 'ADMIN_TRIAL',
          currentPeriodEnd: { lte: now },
        },
        include: { organization: { select: { id: true, name: true, ownerId: true } } },
        take: 50,
      });
      for (const trial of expiredTrials) {
        await this.prisma.subscription.update({
          where: { id: trial.id },
          data: { status: 'CANCELED', canceledAt: now, autoRenew: false, cancelAtPeriodEnd: false },
        });
        await this.notifications
          .create({
            organizationId: trial.organizationId,
            userId: trial.organization.ownerId,
            type: 'billing.free_trial_ended',
            title: 'Your Free Trial period has ended',
            body: `The complimentary Free Trial for "${trial.organization.name}" ended on ${now.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: '2-digit', timeZone: 'UTC' })}. No invoice was charged.`,
            metadata: { subscriptionId: trial.id, href: '/dashboard/billing' },
            sendEmail: false,
          })
          .catch(() => {});
      }

      const dueSubs = await this.prisma.subscription.findMany({
        where: {
          ...(organizationId ? { organizationId } : {}),
          status: { in: ['ACTIVE', 'PAST_DUE'] },
          autoRenew: true,
          cancelAtPeriodEnd: false,
          currentPeriodEnd: { lte: new Date(now.getTime() + 60_000) },
        },
        include: {
          plan: true,
          organization: {
            include: {
              paymentMethods: {
                where: { status: 'ACTIVE', autoChargeReady: true, vaultTokenId: { not: null } },
                orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
                take: 1,
              },
            },
          },
          paymentMethod: true,
        },
        take: 50,
      });

      summary.checked = dueSubs.length;

      for (const sub of dueSubs) {
        if (!sub.organization.autoPayEnabled) continue;

        const interval = (sub.interval as PayPalBillingInterval) || 'MONTHLY';

        // Rail 1: Native PayPal Subscription (pp_sub_I-...) reconciliation
        if (
          sub.externalSubscriptionId?.startsWith('pp_sub_') &&
          !sub.externalSubscriptionId.startsWith('pp_sub_ord_') &&
          !sub.externalSubscriptionId.startsWith('pp_sub_sale_')
        ) {
          const ppSubId = sub.externalSubscriptionId.replace(/^pp_sub_/, '');
          try {
            const remote = await this.appConfig.paypal.getSubscription(ppSubId);
            if (remote.status === 'ACTIVE' && remote.lastPaymentId && remote.lastPaymentAmountCents) {
              const existingPayment = await this.prisma.payment.findUnique({
                where: { externalTransactionId: `pp_sale_${remote.lastPaymentId}` },
              });
              if (!existingPayment) {
                await this.billingService.recordVerifiedRenewalSale({
                  organizationId: sub.organizationId,
                  planCode: sub.plan.code,
                  interval,
                  paypalSubscriptionId: ppSubId,
                  saleId: remote.lastPaymentId,
                  customId: remote.customId ?? undefined,
                  amountCents: remote.lastPaymentAmountCents,
                  paidAt: remote.lastPaymentTime ?? now,
                  periodEnd: remote.nextBillingTime ?? undefined,
                });
                summary.syncedPayPal += 1;
              } else if (remote.nextBillingTime && (!sub.currentPeriodEnd || remote.nextBillingTime > sub.currentPeriodEnd)) {
                await this.prisma.subscription.update({
                  where: { id: sub.id },
                  data: { currentPeriodEnd: remote.nextBillingTime, status: 'ACTIVE', lastAutoChargeError: null },
                });
                summary.syncedPayPal += 1;
              }
            } else if (remote.status === 'CANCELLED' || remote.status === 'EXPIRED') {
              await this.prisma.subscription.update({
                where: { id: sub.id },
                data: { status: 'CANCELED', canceledAt: now, autoRenew: false },
              });
            } else if (remote.status === 'SUSPENDED') {
              await this.prisma.subscription.update({
                where: { id: sub.id },
                data: { status: 'PAST_DUE', pastDueSince: sub.pastDueSince ?? now },
              });
            }
          } catch (err) {
            logger.warn({ subId: sub.id, err: (err as Error).message }, 'PayPal subscription reconciliation failed');
          }
          continue;
        }

        // Rail 2: Off-Session Vaulted Card Auto-Charge
        const pm =
          (sub.paymentMethod?.status === 'ACTIVE' && sub.paymentMethod.vaultTokenId ? sub.paymentMethod : null) ??
          sub.organization.paymentMethods[0] ??
          null;
        if (!pm?.vaultTokenId) continue;

        const cycleAnchor = (sub.currentPeriodEnd ?? now).toISOString().slice(0, 16);
        const cycleIdempotencyKey = `cb-auto-${sub.id}-${cycleAnchor.replace(/[^0-9A-Za-z]/g, '')}`.slice(0, 100);
        const ledgerIdempotency = ledgerKey('auto-renew', cycleIdempotencyKey);

        // Strict idempotency guard: never charge the same billing cycle twice
        const alreadyCharged = await this.prisma.billingLedgerEntry.findUnique({
          where: { idempotencyKey: ledgerIdempotency },
        });
        if (alreadyCharged) continue;

        const priced = priceForInterval(
          {
            monthlyPriceCents: sub.plan.monthlyPriceCents,
            dailyPriceCents: sub.plan.dailyPriceCents,
            weeklyPriceCents: sub.plan.weeklyPriceCents,
            annualDiscountPercent: Number(sub.plan.annualDiscountPercent),
            isCustomPricing: sub.plan.isCustomPricing,
          },
          interval,
          sub.customPriceCents,
        );
        const amountCents = priced.amountCents;
        if (!amountCents || amountCents <= 0) continue;

        try {
          const customId = buildCloudbaseTxRef(sub.organizationId, sub.plan.code, interval, `auto${Date.now().toString(36)}`);
          const charged = await this.appConfig.paypal.chargeVaultedPaymentToken({
            vaultTokenId: pm.vaultTokenId,
            amountCents,
            description: `Database Orbit ${sub.plan.name} Renewal (${interval} USD)`,
            customId,
            idempotencyKey: cycleIdempotencyKey,
            isSubsequentRenewal: true,
            previousNetworkTransaction: pm.networkTxId
              ? { id: pm.networkTxId, network: pm.networkTxNetwork, date: pm.networkTxDate }
              : undefined,
          });

          if (charged.status !== 'COMPLETED') {
            throw new Error(`Card auto-charge returned status ${charged.status}`);
          }

          const nextEnd = new Date(now.getTime() + billingIntervalDurationMs(interval));
          await this.billingService.recordVerifiedRenewalSale({
            organizationId: sub.organizationId,
            planCode: sub.plan.code,
            interval,
            paypalSubscriptionId: `ord_${charged.orderId}`,
            saleId: charged.captureId,
            customId,
            amountCents: charged.amountCents,
            paidAt: charged.paidAt,
            periodEnd: nextEnd,
            paymentMethodId: pm.id,
            ledgerIdempotencyKey: ledgerIdempotency,
          });

          await this.prisma.subscription.update({
            where: { id: sub.id },
            data: {
              lastAutoChargeAt: charged.paidAt,
              lastAutoChargeError: null,
              paymentRetryCount: 0,
              paymentMethodId: pm.id,
            },
          });

          await this.audit.log({
            actorType: 'SYSTEM',
            organizationId: sub.organizationId,
            action: 'billing.auto_charge.succeeded',
            resourceType: 'Subscription',
            resourceId: sub.id,
            metadata: { interval, amountCents: charged.amountCents, captureId: charged.captureId, last4: pm.last4 },
          });

          summary.renewedVault += 1;
        } catch (err) {
          const reason = (err as Error).message || 'Automatic renewal card charge failed';
          const attempts = sub.paymentRetryCount + 1;
          const action = dunningAction(attempts);

          await this.prisma.payment.create({
            data: {
              organizationId: sub.organizationId,
              paymentProvider: 'PAYPAL',
              amountCents,
              currency: 'USD',
              status: 'FAILED',
              failureCode: 'auto_charge_failed',
              failureMessage: reason.slice(0, 240),
            },
          });

          await this.prisma.subscription.update({
            where: { id: sub.id },
            data: {
              status: action === 'SUSPEND' ? 'UNPAID' : 'PAST_DUE',
              pastDueSince: sub.pastDueSince ?? now,
              paymentRetryCount: attempts,
              lastAutoChargeError: reason.slice(0, 240),
            },
          });

          await this.notifications.create({
            organizationId: sub.organizationId,
            type: 'billing.auto_charge_failed',
            title: 'Automatic subscription charge failed',
            body: `Could not process renewal for card ending in ${pm.last4} on Database Orbit ${sub.plan.name}. Please update your default card in Payment Settings.`,
            metadata: { subscriptionId: sub.id, attempts },
          });

          summary.failed += 1;
        }
      }
      // Also run standalone Cloud VPS monthly renewals, scheduled cancellations, and unpaid suspension dunning
      if (this.vpsService) {
        const vpsSummary = await this.vpsService.runVpsRenewalCycle(organizationId).catch((err) => {
          logger.warn({ err: (err as Error).message }, 'VPS auto-billing cycle warning');
          return { checked: 0, renewed: 0, canceledAtEnd: 0, suspended: 0, terminatedUnpaid: 0, failed: 0 };
        });
        summary.checked += vpsSummary.checked;
        summary.renewedVault += vpsSummary.renewed;
        summary.failed += vpsSummary.failed;
      }
    } finally {
      this.running = false;
    }

    return summary;
  }
}
