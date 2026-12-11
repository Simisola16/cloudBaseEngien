/**
 * Pure interpretation of Stripe webhook events into Cloudbase effects.
 * The API layer applies the effects to the database inside an idempotent transaction
 * (WebhookEvent unique on [source, eventId]); this module has no I/O so it is easy to test.
 */

export type StripeEffect =
  | {
      type: 'CHECKOUT_COMPLETED';
      organizationId?: string;
      planCode?: string;
      interval?: 'MONTHLY' | 'ANNUAL';
      stripeCustomerId?: string;
      stripeSubscriptionId?: string;
      paymentStatus?: string;
    }
  | {
      type: 'SUBSCRIPTION_SYNC';
      stripeSubscriptionId: string;
      stripeCustomerId?: string;
      status: 'INCOMPLETE' | 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | 'UNPAID';
      interval?: 'MONTHLY' | 'ANNUAL';
      priceId?: string;
      organizationId?: string;
      planCode?: string;
      cancelAtPeriodEnd: boolean;
      currentPeriodStart?: Date;
      currentPeriodEnd?: Date;
    }
  | { type: 'SUBSCRIPTION_CANCELED'; stripeSubscriptionId: string; stripeCustomerId?: string; canceledAt: Date }
  | {
      type: 'INVOICE_UPSERT' | 'INVOICE_PAID' | 'INVOICE_PAYMENT_FAILED';
      stripeInvoiceId: string;
      stripeCustomerId?: string;
      stripeSubscriptionId?: string;
      paymentIntentId?: string;
      number?: string;
      status: 'DRAFT' | 'OPEN' | 'PAID' | 'VOID' | 'UNCOLLECTIBLE';
      amountDueCents: number;
      amountPaidCents: number;
      currency: string;
      periodStart?: Date;
      periodEnd?: Date;
      hostedInvoiceUrl?: string;
      pdfUrl?: string;
      attemptCount?: number;
      nextPaymentAttempt?: Date;
      failureCode?: string;
      failureMessage?: string;
      paidAt?: Date;
    }
  | {
      type: 'CHARGE_REFUNDED';
      chargeId: string;
      paymentIntentId?: string;
      stripeCustomerId?: string;
      amountRefundedCents: number;
      amountCents: number;
      fullyRefunded: boolean;
    }
  | { type: 'IGNORED'; eventType: string };

/** Minimal structural view of a Stripe event, so tests do not need the SDK. */
export interface StripeEventLike {
  id: string;
  type: string;
  data: { object: Record<string, any> };
}

const toDate = (unix: unknown): Date | undefined => (typeof unix === 'number' ? new Date(unix * 1000) : undefined);
const idOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : v && typeof v === 'object' && 'id' in (v as object) ? String((v as { id: unknown }).id) : undefined);

function mapSubscriptionStatus(s: string): 'INCOMPLETE' | 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | 'UNPAID' {
  switch (s) {
    case 'active':
      return 'ACTIVE';
    case 'trialing':
      return 'TRIALING';
    case 'past_due':
      return 'PAST_DUE';
    case 'canceled':
      return 'CANCELED';
    case 'unpaid':
      return 'UNPAID';
    default:
      return 'INCOMPLETE'; // incomplete, incomplete_expired, paused
  }
}

function mapInvoiceStatus(s: string | null | undefined): 'DRAFT' | 'OPEN' | 'PAID' | 'VOID' | 'UNCOLLECTIBLE' {
  switch (s) {
    case 'paid':
      return 'PAID';
    case 'open':
      return 'OPEN';
    case 'void':
      return 'VOID';
    case 'uncollectible':
      return 'UNCOLLECTIBLE';
    default:
      return 'DRAFT';
  }
}

function intervalFromSubscription(sub: Record<string, any>): 'MONTHLY' | 'ANNUAL' | undefined {
  const metaInterval = sub.metadata?.interval;
  if (metaInterval === 'MONTHLY' || metaInterval === 'ANNUAL') return metaInterval;
  const stripeInterval = sub.items?.data?.[0]?.price?.recurring?.interval ?? sub.plan?.interval;
  if (stripeInterval === 'year') return 'ANNUAL';
  if (stripeInterval === 'month') return 'MONTHLY';
  return undefined;
}

function invoiceSubscriptionId(inv: Record<string, any>): string | undefined {
  return idOf(inv.subscription) ?? idOf(inv.parent?.subscription_details?.subscription);
}

function invoicePaymentIntentId(inv: Record<string, any>): string | undefined {
  return idOf(inv.payment_intent);
}

export function interpretStripeEvent(event: StripeEventLike): StripeEffect[] {
  const obj = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed':
      return [
        {
          type: 'CHECKOUT_COMPLETED',
          organizationId: obj.metadata?.organizationId ?? obj.client_reference_id ?? undefined,
          planCode: obj.metadata?.planCode,
          interval: obj.metadata?.interval === 'ANNUAL' ? 'ANNUAL' : obj.metadata?.interval === 'MONTHLY' ? 'MONTHLY' : undefined,
          stripeCustomerId: idOf(obj.customer),
          stripeSubscriptionId: idOf(obj.subscription),
          paymentStatus: obj.payment_status,
        },
      ];
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      const item = obj.items?.data?.[0];
      return [
        {
          type: 'SUBSCRIPTION_SYNC',
          stripeSubscriptionId: obj.id,
          stripeCustomerId: idOf(obj.customer),
          status: mapSubscriptionStatus(obj.status),
          interval: intervalFromSubscription(obj),
          priceId: item?.price?.id,
          organizationId: obj.metadata?.organizationId,
          planCode: obj.metadata?.planCode,
          cancelAtPeriodEnd: Boolean(obj.cancel_at_period_end),
          currentPeriodStart: toDate(obj.current_period_start ?? item?.current_period_start),
          currentPeriodEnd: toDate(obj.current_period_end ?? item?.current_period_end),
        },
      ];
    }
    case 'customer.subscription.deleted':
      return [{ type: 'SUBSCRIPTION_CANCELED', stripeSubscriptionId: obj.id, stripeCustomerId: idOf(obj.customer), canceledAt: toDate(obj.canceled_at) ?? new Date() }];
    case 'invoice.created':
    case 'invoice.finalized':
    case 'invoice.paid':
    case 'invoice.payment_succeeded':
    case 'invoice.payment_failed': {
      const failed = event.type === 'invoice.payment_failed';
      const paid = event.type === 'invoice.paid' || event.type === 'invoice.payment_succeeded';
      const lastError = obj.last_finalization_error ?? undefined;
      return [
        {
          type: failed ? 'INVOICE_PAYMENT_FAILED' : paid ? 'INVOICE_PAID' : 'INVOICE_UPSERT',
          stripeInvoiceId: obj.id,
          stripeCustomerId: idOf(obj.customer),
          stripeSubscriptionId: invoiceSubscriptionId(obj),
          paymentIntentId: invoicePaymentIntentId(obj),
          number: obj.number ?? undefined,
          status: paid ? 'PAID' : mapInvoiceStatus(obj.status),
          amountDueCents: obj.amount_due ?? 0,
          amountPaidCents: obj.amount_paid ?? 0,
          currency: String(obj.currency ?? 'usd').toUpperCase(),
          periodStart: toDate(obj.period_start),
          periodEnd: toDate(obj.period_end),
          hostedInvoiceUrl: obj.hosted_invoice_url ?? undefined,
          pdfUrl: obj.invoice_pdf ?? undefined,
          attemptCount: obj.attempt_count,
          nextPaymentAttempt: toDate(obj.next_payment_attempt),
          failureCode: failed ? lastError?.code ?? 'payment_failed' : undefined,
          failureMessage: failed ? lastError?.message ?? 'The payment attempt failed.' : undefined,
          paidAt: paid ? toDate(obj.status_transitions?.paid_at) ?? new Date() : undefined,
        },
      ];
    }
    case 'charge.refunded':
      return [
        {
          type: 'CHARGE_REFUNDED',
          chargeId: obj.id,
          paymentIntentId: idOf(obj.payment_intent),
          stripeCustomerId: idOf(obj.customer),
          amountRefundedCents: obj.amount_refunded ?? 0,
          amountCents: obj.amount ?? 0,
          fullyRefunded: Boolean(obj.refunded),
        },
      ];
    default:
      return [{ type: 'IGNORED', eventType: event.type }];
  }
}

/** Dunning schedule: how many days after the first failure each retry occurs, then suspension. */
export function dunningAction(attemptCount: number, maxAttempts = 4): 'RETRY' | 'SUSPEND' {
  return attemptCount >= maxAttempts ? 'SUSPEND' : 'RETRY';
}
