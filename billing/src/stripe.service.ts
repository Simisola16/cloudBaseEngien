import Stripe from 'stripe';

export class BillingProviderUnconfiguredError extends Error {
  readonly code = 'BILLING_UNCONFIGURED';
  constructor(message = 'Stripe is not configured. Set STRIPE_SECRET_KEY (and STRIPE_WEBHOOK_SECRET) to enable billing.') {
    super(message);
    this.name = 'BillingProviderUnconfiguredError';
  }
}

export class WebhookSignatureError extends Error {
  readonly code = 'WEBHOOK_SIGNATURE_INVALID';
  constructor(message = 'Webhook signature verification failed.') {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

export interface StripeBillingConfig {
  secretKey?: string;
  webhookSecret?: string;
}

export interface PlanPriceInput {
  planCode: string;
  planName: string;
  existingProductId?: string | null;
  monthlyAmountCents: number;
  annualAmountCents: number;
}

/**
 * Thin, testable wrapper over the Stripe SDK. It never reports payment success itself:
 * subscription/payment state only changes through verified webhooks (see webhook.ts).
 */
export class StripeBilling {
  private readonly client?: Stripe;
  private readonly webhookSecret?: string;

  constructor(config: StripeBillingConfig, client?: Stripe) {
    this.webhookSecret = config.webhookSecret;
    if (client) this.client = client;
    else if (config.secretKey) this.client = new Stripe(config.secretKey, { maxNetworkRetries: 2, appInfo: { name: 'Cloudbase' } });
  }

  get isConfigured(): boolean {
    return Boolean(this.client);
  }

  get isWebhookConfigured(): boolean {
    return Boolean(this.client && this.webhookSecret);
  }

  private stripe(): Stripe {
    if (!this.client) throw new BillingProviderUnconfiguredError();
    return this.client;
  }

  async createCustomer(input: { email: string; name: string; organizationId: string }, idempotencyKey?: string): Promise<string> {
    const customer = await this.stripe().customers.create(
      { email: input.email, name: input.name, metadata: { organizationId: input.organizationId } },
      idempotencyKey ? { idempotencyKey } : undefined,
    );
    return customer.id;
  }

  /** Creates (or reuses) a Stripe product and recurring prices matching Cloudbase's admin-editable plan pricing. */
  async ensurePlanPrices(input: PlanPriceInput): Promise<{ productId: string; monthlyPriceId: string; annualPriceId: string }> {
    const stripe = this.stripe();
    let productId = input.existingProductId ?? undefined;
    if (!productId) {
      const product = await stripe.products.create({ name: `Cloudbase ${input.planName}`, metadata: { planCode: input.planCode } });
      productId = product.id;
    }
    const monthly = await stripe.prices.create({
      product: productId,
      currency: 'usd',
      unit_amount: input.monthlyAmountCents,
      recurring: { interval: 'month' },
      metadata: { planCode: input.planCode, interval: 'MONTHLY' },
    });
    const annual = await stripe.prices.create({
      product: productId,
      currency: 'usd',
      unit_amount: input.annualAmountCents,
      recurring: { interval: 'year' },
      metadata: { planCode: input.planCode, interval: 'ANNUAL' },
    });
    return { productId, monthlyPriceId: monthly.id, annualPriceId: annual.id };
  }

  async createCheckoutSession(input: {
    customerId: string;
    priceId: string;
    organizationId: string;
    planCode: string;
    interval: 'MONTHLY' | 'ANNUAL';
    successUrl: string;
    cancelUrl: string;
    idempotencyKey?: string;
  }): Promise<{ id: string; url: string | null }> {
    const session = await this.stripe().checkout.sessions.create(
      {
        mode: 'subscription',
        customer: input.customerId,
        line_items: [{ price: input.priceId, quantity: 1 }],
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        client_reference_id: input.organizationId,
        allow_promotion_codes: true,
        metadata: { organizationId: input.organizationId, planCode: input.planCode, interval: input.interval },
        subscription_data: { metadata: { organizationId: input.organizationId, planCode: input.planCode, interval: input.interval } },
      },
      input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined,
    );
    return { id: session.id, url: session.url };
  }

  async createPortalSession(customerId: string, returnUrl: string): Promise<{ url: string }> {
    const session = await this.stripe().billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
    return { url: session.url };
  }

  /** Switches the subscription to a different price, prorating the change. */
  async changeSubscriptionPrice(subscriptionId: string, newPriceId: string, metadata?: Record<string, string>): Promise<void> {
    const stripe = this.stripe();
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const item = sub.items.data[0];
    if (!item) throw new Error('Subscription has no items to update.');
    await stripe.subscriptions.update(subscriptionId, {
      items: [{ id: item.id, price: newPriceId }],
      proration_behavior: 'create_prorations',
      ...(metadata ? { metadata } : {}),
    });
  }

  async cancelSubscription(subscriptionId: string, options: { atPeriodEnd: boolean }): Promise<void> {
    const stripe = this.stripe();
    if (options.atPeriodEnd) {
      await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
    } else {
      await stripe.subscriptions.cancel(subscriptionId);
    }
  }

  async resumeSubscription(subscriptionId: string): Promise<void> {
    await this.stripe().subscriptions.update(subscriptionId, { cancel_at_period_end: false });
  }

  async createRefund(input: { paymentIntentId: string; amountCents?: number; reason?: 'requested_by_customer' | 'duplicate' | 'fraudulent' }, idempotencyKey?: string): Promise<{ id: string; status: string | null; amount: number }> {
    const refund = await this.stripe().refunds.create(
      {
        payment_intent: input.paymentIntentId,
        ...(input.amountCents ? { amount: input.amountCents } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      },
      idempotencyKey ? { idempotencyKey } : undefined,
    );
    return { id: refund.id, status: refund.status, amount: refund.amount };
  }

  /** Verifies the Stripe signature over the RAW request body. Throws WebhookSignatureError on any mismatch. */
  constructEvent(rawBody: Buffer | string, signature: string | undefined): Stripe.Event {
    const stripe = this.stripe();
    if (!this.webhookSecret) throw new BillingProviderUnconfiguredError('STRIPE_WEBHOOK_SECRET is not configured; webhooks cannot be verified.');
    if (!signature) throw new WebhookSignatureError('Missing Stripe-Signature header.');
    try {
      return stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch {
      throw new WebhookSignatureError();
    }
  }
}
