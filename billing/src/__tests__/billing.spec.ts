import {
  checkInstanceLimit,
  calculateOverage,
  priceForInterval,
  classifyPlanChange,
  canDowngrade,
  resolveProviderMapping,
  estimateMargin,
  prorateByHours,
  ledgerKey,
  summarizeLedger,
  filterNewEntries,
  reconcileUsageCharge,
  reconcileProviderCost,
  interpretStripeEvent,
  dunningAction,
  StripeBilling,
  FlutterwaveBilling,
  FlutterwaveBillingError,
  PayPalBilling,
  PayPalBillingError,
  interpretPayPalEvent,
  buildCloudbaseTxRef,
  parseCloudbaseTxRef,
  interpretFlutterwaveEvent,
  BillingProviderUnconfiguredError,
  WebhookSignatureError,
} from '../index';
import Stripe from 'stripe';

const starter = {
  maxDatabaseInstances: 1,
  includedStorageGb: 10,
  includedTransferGb: 100,
  features: [],
  backups: 'DAILY_WHERE_SUPPORTED' as const,
  monitoring: 'BASIC' as const,
  support: 'COMMUNITY' as const,
  teamCollaboration: false,
  highAvailabilityOptions: false,
};
const rates = { storagePerGbCents: 30, transferPerGbCents: 9, extraInstanceCents: 1500 };

describe('entitlements', () => {
  it('enforces instance limits and treats null as unlimited', () => {
    expect(checkInstanceLimit(starter, 0).allowed).toBe(true);
    const blocked = checkInstanceLimit(starter, 1);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain('1 database instance;');
    expect(checkInstanceLimit({ ...starter, maxDatabaseInstances: null }, 500).allowed).toBe(true);
  });

  it('computes overage charges only above included allowances', () => {
    expect(calculateOverage(starter, rates, { storageGb: 10, transferGb: 100, instances: 1 }).totalCents).toBe(0);
    const o = calculateOverage(starter, rates, { storageGb: 15, transferGb: 150, instances: 2 });
    expect(o).toMatchObject({ storageOverageGb: 5, transferOverageGb: 50, extraInstances: 1, storageCents: 150, transferCents: 450, instanceCents: 1500, totalCents: 2100 });
  });

  it('does not charge overage for custom (null) allowances', () => {
    const ent = { ...starter, includedStorageGb: null, includedTransferGb: null, maxDatabaseInstances: null };
    expect(calculateOverage(ent, rates, { storageGb: 9999, transferGb: 9999, instances: 99 }).totalCents).toBe(0);
  });

  it('prices annual billing with the configurable discount in USD cents', () => {
    const plan = { monthlyPriceCents: 9900, annualDiscountPercent: 17, isCustomPricing: false };
    expect(priceForInterval(plan, 'MONTHLY').amountCents).toBe(9900);
    const annual = priceForInterval(plan, 'ANNUAL');
    expect(annual.amountCents).toBe(Math.round(9900 * 12 * 0.83));
    expect(annual.effectiveMonthlyCents).toBeLessThan(9900);
    expect(priceForInterval({ ...plan, annualDiscountPercent: 0 }, 'ANNUAL').amountCents).toBe(9900 * 12);
  });

  it('returns no price for custom enterprise plans unless a negotiated price exists', () => {
    const ent = { monthlyPriceCents: null, annualDiscountPercent: 0, isCustomPricing: true };
    expect(priceForInterval(ent, 'MONTHLY').amountCents).toBeNull();
    expect(priceForInterval(ent, 'MONTHLY', 500000).amountCents).toBe(500000);
  });

  it('classifies upgrades, downgrades and enterprise changes', () => {
    const s = { monthlyPriceCents: 2900, isCustomPricing: false };
    const g = { monthlyPriceCents: 9900, isCustomPricing: false };
    const e = { monthlyPriceCents: null, isCustomPricing: true };
    expect(classifyPlanChange(s, g)).toBe('UPGRADE');
    expect(classifyPlanChange(g, s)).toBe('DOWNGRADE');
    expect(classifyPlanChange(s, s)).toBe('LATERAL');
    expect(classifyPlanChange(g, e)).toBe('REQUIRES_CONTACT');
    expect(classifyPlanChange(e, g)).toBe('DOWNGRADE');
  });

  it('blocks downgrades that would exceed the target plan limits', () => {
    expect(canDowngrade(starter, { storageGb: 1, transferGb: 1, instances: 3 }).allowed).toBe(false);
    expect(canDowngrade(starter, { storageGb: 1, transferGb: 1, instances: 1 }).allowed).toBe(true);
  });

  it('maps plans to provider tiers only where an administrator configured a mapping', () => {
    const mappings = [
      { providerCode: 'mongodb-atlas', engine: 'MONGODB' as const, providerTier: 'M10', estimatedMonthlyCostCents: 5700 },
      { providerCode: 'aws-rds', engine: 'POSTGRESQL' as const, providerTier: 'db.t4g.micro', estimatedMonthlyCostCents: 1300 },
    ];
    expect(resolveProviderMapping(mappings, 'mongodb-atlas')?.providerTier).toBe('M10');
    expect(resolveProviderMapping(mappings, 'aws-rds', 'MYSQL')).toBeUndefined();
    expect(resolveProviderMapping(mappings, 'supabase')).toBeUndefined();
  });

  it('estimates margins and prorates provider cost', () => {
    expect(estimateMargin(9900, 5700)).toEqual({ retailMonthlyCents: 9900, providerCostCents: 5700, marginCents: 4200, marginPercent: 42.4 });
    expect(estimateMargin(0, 100).marginPercent).toBeNull();
    expect(prorateByHours(7300, 73)).toBe(730);
    expect(prorateByHours(7300, -5)).toBe(0);
  });
});

describe('billing ledger', () => {
  it('builds deterministic idempotency keys', () => {
    expect(ledgerKey('invoice', 'in_123')).toBe('invoice:in_123');
  });

  it('summarizes charges, credits, refunds and provider costs separately from estimates', () => {
    const s = summarizeLedger([
      { type: 'SUBSCRIPTION_CHARGE', amountCents: 9900, isFinal: true },
      { type: 'USAGE_CHARGE', amountCents: 2100, isFinal: false },
      { type: 'USAGE_CHARGE', amountCents: 500, isFinal: true },
      { type: 'CREDIT', amountCents: -1000, isFinal: true },
      { type: 'REFUND', amountCents: -2000, isFinal: true },
      { type: 'ADJUSTMENT', amountCents: 300, isFinal: true },
      { type: 'PROVIDER_COST', amountCents: 5700, isFinal: false },
      { type: 'INVOICE', amountCents: 12000, isFinal: true },
    ]);
    expect(s.netRevenueCents).toBe(9900 + 2100 + 500 + 300 - 1000 - 2000);
    expect(s.grossMarginCents).toBe(s.netRevenueCents - 5700);
    expect(s.estimatedCents).toBe(2100);
    expect(s.finalizedCents).toBe(10400);
    expect(s.creditsCents).toBe(1000);
    expect(s.refundsCents).toBe(2000);
  });

  it('prevents double-posting when a webhook or metering run is retried', () => {
    const candidates = [{ idempotencyKey: 'a' }, { idempotencyKey: 'b' }, { idempotencyKey: 'a' }];
    expect(filterNewEntries(candidates, ['b'])).toEqual([{ idempotencyKey: 'a' }]);
    expect(filterNewEntries(candidates, [])).toHaveLength(2);
  });

  it('reconciles estimated usage with final charges', () => {
    expect(reconcileUsageCharge(2100, 2400)).toMatchObject({ deltaCents: 300, needsAdjustment: true });
    expect(reconcileUsageCharge(2100, 2100).needsAdjustment).toBe(false);
    expect(reconcileUsageCharge(2100, 2150, 100).needsAdjustment).toBe(false);
  });

  it('flags provider cost variances above the threshold', () => {
    expect(reconcileProviderCost(10000, 10500).status).toBe('RECONCILED');
    expect(reconcileProviderCost(10000, 13000)).toMatchObject({ status: 'DISPUTED', variancePercent: 30 });
    expect(reconcileProviderCost(0, 500).status).toBe('DISPUTED');
  });
});

describe('Stripe webhook interpretation', () => {
  const ev = (type: string, object: Record<string, any>) => ({ id: `evt_${type}`, type, data: { object } });

  it('interprets completed checkout sessions as a hint, carrying organization metadata', () => {
    const [e] = interpretStripeEvent(ev('checkout.session.completed', { customer: 'cus_1', subscription: 'sub_1', metadata: { organizationId: 'org1', planCode: 'growth', interval: 'ANNUAL' }, payment_status: 'paid' }));
    expect(e).toMatchObject({ type: 'CHECKOUT_COMPLETED', organizationId: 'org1', planCode: 'growth', interval: 'ANNUAL', stripeSubscriptionId: 'sub_1' });
  });

  it('maps subscription lifecycle events', () => {
    const [sync] = interpretStripeEvent(ev('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1', status: 'past_due', cancel_at_period_end: true, current_period_start: 1700000000, current_period_end: 1702592000, metadata: { organizationId: 'org1' }, items: { data: [{ price: { id: 'price_1', recurring: { interval: 'year' } } }] } }));
    expect(sync).toMatchObject({ type: 'SUBSCRIPTION_SYNC', status: 'PAST_DUE', interval: 'ANNUAL', cancelAtPeriodEnd: true, priceId: 'price_1' });
    const [del] = interpretStripeEvent(ev('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_1', canceled_at: 1700000000 }));
    expect(del).toMatchObject({ type: 'SUBSCRIPTION_CANCELED', stripeSubscriptionId: 'sub_1' });
  });

  it('maps successful and failed invoice payments', () => {
    const [paid] = interpretStripeEvent(ev('invoice.paid', { id: 'in_1', customer: 'cus_1', subscription: 'sub_1', payment_intent: 'pi_1', status: 'paid', amount_due: 9900, amount_paid: 9900, currency: 'usd', status_transitions: { paid_at: 1700000000 } }));
    expect(paid).toMatchObject({ type: 'INVOICE_PAID', status: 'PAID', amountPaidCents: 9900, currency: 'USD', paymentIntentId: 'pi_1' });
    const [failed] = interpretStripeEvent(ev('invoice.payment_failed', { id: 'in_2', customer: 'cus_1', subscription: 'sub_1', status: 'open', amount_due: 9900, amount_paid: 0, currency: 'usd', attempt_count: 2, next_payment_attempt: 1700500000 }));
    expect(failed).toMatchObject({ type: 'INVOICE_PAYMENT_FAILED', status: 'OPEN', attemptCount: 2 });
  });

  it('supports the newer invoice parent.subscription_details shape', () => {
    const [e] = interpretStripeEvent(ev('invoice.paid', { id: 'in_3', customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_9' } }, status: 'paid', amount_due: 100, amount_paid: 100, currency: 'usd' }));
    expect((e as any).stripeSubscriptionId).toBe('sub_9');
  });

  it('maps refunds and ignores unrelated events', () => {
    const [r] = interpretStripeEvent(ev('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1', amount: 9900, amount_refunded: 4000, refunded: false }));
    expect(r).toMatchObject({ type: 'CHARGE_REFUNDED', amountRefundedCents: 4000, fullyRefunded: false });
    expect(interpretStripeEvent(ev('customer.created', {}))).toEqual([{ type: 'IGNORED', eventType: 'customer.created' }]);
  });

  it('suspends only after the configured number of failed attempts', () => {
    expect(dunningAction(1)).toBe('RETRY');
    expect(dunningAction(4)).toBe('SUSPEND');
    expect(dunningAction(2, 2)).toBe('SUSPEND');
  });
});

describe('StripeBilling', () => {
  it('reports unconfigured state honestly and refuses to operate', async () => {
    const billing = new StripeBilling({});
    expect(billing.isConfigured).toBe(false);
    await expect(billing.createPortalSession('cus_1', 'https://x')).rejects.toBeInstanceOf(BillingProviderUnconfiguredError);
    expect(() => billing.constructEvent('{}', 'sig')).toThrow(BillingProviderUnconfiguredError);
  });

  it('verifies webhook signatures over the raw body and rejects forgeries', () => {
    const secret = 'whsec_test_secret';
    const billing = new StripeBilling({ secretKey: 'sk_test_dummy', webhookSecret: secret });
    expect(billing.isWebhookConfigured).toBe(true);
    const stripe = new Stripe('sk_test_dummy');
    const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'invoice.paid', data: { object: {} } });
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
    expect(billing.constructEvent(payload, header).id).toBe('evt_1');
    expect(() => billing.constructEvent(payload + ' ', header)).toThrow(WebhookSignatureError);
    expect(() => billing.constructEvent(payload, undefined)).toThrow(WebhookSignatureError);
    const wrong = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_other' });
    expect(() => billing.constructEvent(payload, wrong)).toThrow(WebhookSignatureError);
  });

  it('creates checkout sessions through the SDK with organization metadata (mock client)', async () => {
    const create = jest.fn().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.example/cs_1' });
    const fake = { checkout: { sessions: { create } } } as unknown as Stripe;
    const billing = new StripeBilling({ secretKey: 'sk_test_x' }, fake);
    const session = await billing.createCheckoutSession({ customerId: 'cus_1', priceId: 'price_1', organizationId: 'org1', planCode: 'growth', interval: 'MONTHLY', successUrl: 'https://s', cancelUrl: 'https://c', idempotencyKey: 'k1' });
    expect(session.url).toContain('checkout');
    const [params, opts] = create.mock.calls[0];
    expect(params.mode).toBe('subscription');
    expect(params.metadata).toMatchObject({ organizationId: 'org1', planCode: 'growth' });
    expect(opts).toEqual({ idempotencyKey: 'k1' });
  });

  it('issues refunds and cancellations through the SDK (mock client)', async () => {
    const refundCreate = jest.fn().mockResolvedValue({ id: 're_1', status: 'succeeded', amount: 500 });
    const update = jest.fn().mockResolvedValue({});
    const cancel = jest.fn().mockResolvedValue({});
    const fake = { refunds: { create: refundCreate }, subscriptions: { update, cancel } } as unknown as Stripe;
    const billing = new StripeBilling({ secretKey: 'sk_test_x' }, fake);
    expect((await billing.createRefund({ paymentIntentId: 'pi_1', amountCents: 500 })).id).toBe('re_1');
    await billing.cancelSubscription('sub_1', { atPeriodEnd: true });
    expect(update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true });
    await billing.cancelSubscription('sub_1', { atPeriodEnd: false });
    expect(cancel).toHaveBeenCalledWith('sub_1');
  });
});

describe('FlutterwaveBilling (USD)', () => {
  it('reports unconfigured honestly and refuses unconfigured operations', async () => {
    const flw = new FlutterwaveBilling({});
    expect(flw.isConfigured).toBe(false);
    expect(flw.isWebhookConfigured).toBe(false);
    await expect(
      flw.createCheckoutLink({
        txRef: 'cb_org1__starter__MONTHLY__123',
        amountCents: 2900,
        customerEmail: 'dev@example.com',
        customerName: 'Dev',
        organizationId: 'org1',
        planCode: 'starter',
        planName: 'Starter',
        interval: 'MONTHLY',
        redirectUrl: 'https://cloudbase.example/dashboard/billing',
      }),
    ).rejects.toThrow(FlutterwaveBillingError);
  });

  it('verifies verif-hash webhook signatures in constant time and rejects forgeries', () => {
    const flw = new FlutterwaveBilling({
      secretKey: 'FLWSECK_TEST-mock',
      webhookSecretHash: 'cb_flw_wh_secret_12345',
    });
    expect(flw.verifyWebhookSignature('cb_flw_wh_secret_12345')).toBe(true);
    expect(() => flw.verifyWebhookSignature('wrong_hash')).toThrow(FlutterwaveBillingError);
    expect(() => flw.verifyWebhookSignature(undefined)).toThrow(FlutterwaveBillingError);
  });

  it('creates USD payment plans, hosted checkout links, verifies transactions, cancels and refunds via API', async () => {
    const calls: Array<{ url: string; method?: string; body?: any }> = [];
    const mockFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });

      if (url.endsWith('/payment-plans')) {
        return new Response(
          JSON.stringify({ status: 'success', data: { id: 8821, name: 'Cloudbase Growth Monthly', amount: 99, interval: 'monthly', currency: 'USD' } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/payments')) {
        return new Response(
          JSON.stringify({ status: 'success', data: { link: 'https://checkout.flutterwave.com/v3/hosted/pay/abc123' } }),
          { status: 200 },
        );
      }
      if (url.includes('/transactions/9001/verify')) {
        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              id: 9001,
              tx_ref: 'cb_org_1__growth__MONTHLY__n1',
              flw_ref: 'FLW-MOCK-9001',
              status: 'successful',
              amount: 99,
              currency: 'USD',
              customer: { email: 'owner@acme.dev', name: 'Acme Owner' },
              meta: { organizationId: 'org_1', planCode: 'growth', interval: 'MONTHLY' },
              created_at: '2026-12-10T12:00:00Z',
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/subscriptions/551/cancel')) {
        return new Response(JSON.stringify({ status: 'success', data: { status: 'cancelled' } }), { status: 200 });
      }
      if (url.includes('/transactions/9001/refund')) {
        return new Response(
          JSON.stringify({ status: 'success', data: { id: 777, amount_refunded: 99, status: 'completed' } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ status: 'error', message: 'Not found' }), { status: 404 });
    });

    const flw = new FlutterwaveBilling({
      secretKey: 'FLWSECK_TEST-mock',
      webhookSecretHash: 'secret_hash',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const plan = await flw.createPaymentPlan({ name: 'Cloudbase Growth Monthly', amountCents: 9900, interval: 'MONTHLY' });
    expect(plan.id).toBe('8821');
    expect(plan.currency).toBe('USD');

    const txRef = buildCloudbaseTxRef('org_1', 'growth', 'MONTHLY', 'n1');
    expect(parseCloudbaseTxRef(txRef)).toEqual({ organizationId: 'org_1', planCode: 'growth', interval: 'MONTHLY' });

    const checkout = await flw.createCheckoutLink({
      txRef,
      amountCents: 9900,
      customerEmail: 'owner@acme.dev',
      customerName: 'Acme Owner',
      organizationId: 'org_1',
      planCode: 'growth',
      planName: 'Growth',
      interval: 'MONTHLY',
      paymentPlanId: plan.id,
      redirectUrl: 'https://cloudbase.example/dashboard/billing',
    });
    expect(checkout.url).toContain('checkout.flutterwave.com');
    expect(calls[1].body.currency).toBe('USD');
    expect(calls[1].body.amount).toBe(99);
    expect(calls[1].body.payment_plan).toBe('8821');

    const verified = await flw.verifyTransaction('9001');
    expect(verified.status).toBe('successful');
    expect(verified.amountCents).toBe(9900);
    expect(verified.currency).toBe('USD');

    const cancel = await flw.cancelSubscription('551');
    expect(cancel.canceled).toBe(true);

    const refund = await flw.createRefund({ transactionId: '9001', amountCents: 9900 });
    expect(refund.id).toBe('777');
    expect(refund.amount).toBe(9900);
  });

  it('interprets Flutterwave charge.completed and subscription.cancelled webhook payloads', () => {
    const ok = interpretFlutterwaveEvent({
      event: 'charge.completed',
      data: {
        id: 4242,
        tx_ref: 'cb_org_9__starter__MONTHLY__xyz',
        amount: 29,
        currency: 'USD',
        status: 'successful',
        customer: { email: 'user@example.com' },
      },
    });
    expect(ok.type).toBe('CHARGE_SUCCEEDED');
    if (ok.type === 'CHARGE_SUCCEEDED') {
      expect(ok.organizationId).toBe('org_9');
      expect(ok.planCode).toBe('starter');
      expect(ok.amountCents).toBe(2900);
      expect(ok.currency).toBe('USD');
    }

    const failed = interpretFlutterwaveEvent({
      event: 'charge.completed',
      data: { id: 4243, tx_ref: 'cb_org_9__starter__MONTHLY__xyz2', amount: 29, currency: 'USD', status: 'failed' },
    });
    expect(failed.type).toBe('CHARGE_FAILED');

    const canceled = interpretFlutterwaveEvent({
      event: 'subscription.cancelled',
      data: { id: 551, customer: { email: 'user@example.com' } },
    });
    expect(canceled.type).toBe('SUBSCRIPTION_CANCELED');
  });
});

describe('PayPalBilling (USD)', () => {
  it('reports unconfigured honestly and refuses unconfigured operations', async () => {
    const pp = new PayPalBilling({});
    expect(pp.isConfigured).toBe(false);
    expect(pp.isWebhookConfigured).toBe(false);
    await expect(pp.getAccessToken()).rejects.toBeInstanceOf(PayPalBillingError);
    await expect(pp.verifyWebhookSignature({}, {})).rejects.toBeInstanceOf(PayPalBillingError);
  });

  it('rejects missing or invalid PayPal webhook signatures cleanly', async () => {
    const mockFetch = jest.fn(async (url: string) => {
      if (url.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'tok_mock', expires_in: 3600 }), { status: 200 });
      }
      if (url.endsWith('/v1/notifications/verify-webhook-signature')) {
        return new Response(JSON.stringify({ verification_status: 'FAILURE' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const pp = new PayPalBilling({
      clientId: 'cid_mock',
      clientSecret: 'sec_mock',
      webhookId: 'WH_MOCK_1',
      mode: 'sandbox',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await expect(pp.verifyWebhookSignature({}, { id: 'evt_1' })).rejects.toMatchObject({
      code: 'INVALID_SIGNATURE',
      statusCode: 400,
    });

    await expect(
      pp.verifyWebhookSignature(
        {
          authAlgo: 'SHA256withRSA',
          certUrl: 'https://api.sandbox.paypal.com/cert.pem',
          transmissionId: 'tx_1',
          transmissionSig: 'bad_sig',
          transmissionTime: '2026-12-22T12:00:00Z',
        },
        { id: 'evt_1' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE', statusCode: 400 });

    // Never serialize clientSecret or cached tokens via JSON.stringify
    const serialized = JSON.stringify(pp);
    expect(serialized).not.toContain('sec_mock');
    expect(serialized).not.toContain('tok_mock');

    // Reject untrusted cert URLs and reject sandbox cert URLs in live mode
    const livePp = new PayPalBilling({
      clientId: 'cid_live',
      clientSecret: 'sec_live_never_leak',
      webhookId: 'WH_LIVE_1',
      mode: 'live',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(JSON.stringify(livePp)).not.toContain('sec_live_never_leak');
    await expect(
      livePp.verifyWebhookSignature(
        {
          authAlgo: 'SHA256withRSA',
          certUrl: 'https://evil.example/cert.pem',
          transmissionId: 'tx_2',
          transmissionSig: 'sig',
          transmissionTime: '2026-12-22T12:00:00Z',
        },
        { id: 'evt_2' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE', statusCode: 400 });
    await expect(
      livePp.verifyWebhookSignature(
        {
          authAlgo: 'SHA256withRSA',
          certUrl: 'https://api.sandbox.paypal.com/cert.pem',
          transmissionId: 'tx_3',
          transmissionSig: 'sig',
          transmissionTime: '2026-12-22T12:00:00Z',
        },
        { id: 'evt_3' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE', statusCode: 400 });
  });

  it('authenticates, creates USD product/plan/subscription checkout, verifies, cancels, and refunds', async () => {
    const calls: Array<{ url: string; method?: string; body?: any }> = [];
    const mockFetch = jest.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body && typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method, body });
      if (url.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'tok_live_mock', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/v1/catalogs/products?')) {
        return new Response(JSON.stringify({ products: [] }), { status: 200 });
      }
      if (url.endsWith('/v1/catalogs/products')) {
        return new Response(JSON.stringify({ id: 'PROD-CLOUDBASE-1' }), { status: 201 });
      }
      if (url.endsWith('/v1/billing/plans')) {
        return new Response(JSON.stringify({ id: 'P-CLOUDBASE-STARTER', status: 'ACTIVE' }), { status: 201 });
      }
      if (url.endsWith('/v1/billing/subscriptions')) {
        return new Response(
          JSON.stringify({
            id: 'I-SUB-1001',
            status: 'APPROVAL_PENDING',
            links: [
              { rel: 'approve', href: 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-1001' },
            ],
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/v1/billing/subscriptions/I-SUB-1001')) {
        return new Response(
          JSON.stringify({
            id: 'I-SUB-1001',
            status: 'ACTIVE',
            plan_id: 'P-CLOUDBASE-STARTER',
            custom_id: 'cb_org_1__starter__MONTHLY__n1',
            subscriber: { email_address: 'owner@acme.dev' },
            start_time: '2026-12-22T12:00:00Z',
            billing_info: {
              next_billing_time: '2027-01-22T12:00:00Z',
              last_payment: { id: 'SALE-999', amount: { value: '29.00', currency_code: 'USD' }, time: '2026-12-22T12:00:00Z' },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/billing/subscriptions/I-SUB-1001/cancel')) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/v2/checkout/orders')) {
        return new Response(JSON.stringify({ id: 'ORD-V2-1001', status: 'CREATED' }), { status: 201 });
      }
      if (url.endsWith('/v2/checkout/orders/ORD-V2-1001/capture')) {
        return new Response(
          JSON.stringify({
            id: 'ORD-V2-1001',
            status: 'COMPLETED',
            payer: { email_address: 'owner@acme.dev' },
            payment_source: { card: { brand: 'VISA', last_digits: '4242' } },
            purchase_units: [
              {
                custom_id: 'cb_org_1__starter__MONTHLY__n1',
                payments: {
                  captures: [
                    {
                      id: 'CAP-V2-999',
                      status: 'COMPLETED',
                      custom_id: 'cb_org_1__starter__MONTHLY__n1',
                      amount: { value: '29.00', currency_code: 'USD' },
                      create_time: '2026-12-22T12:00:00Z',
                    },
                  ],
                },
              },
            ],
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/v2/payments/captures/SALE-999/refund')) {
        return new Response(JSON.stringify({ id: 'REF-999', amount: { value: '29.00' }, status: 'COMPLETED' }), { status: 201 });
      }
      if (url.endsWith('/v1/payments/sale/SALE-999/refund')) {
        return new Response(JSON.stringify({ id: 'REF-999', amount: { total: '29.00' }, state: 'completed' }), { status: 201 });
      }
      return new Response('{}', { status: 404 });
    });

    const pp = new PayPalBilling({
      clientId: 'cid_mock',
      clientSecret: 'sec_mock',
      webhookId: 'WH_MOCK_1',
      mode: 'sandbox',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const ord = await pp.createOrder({
      amountCents: 2900,
      description: 'CloudBase Starter Plan',
      customId: 'cb_org_1__starter__MONTHLY__n1',
    });
    expect(ord.id).toBe('ORD-V2-1001');

    const cap = await pp.captureOrder('ORD-V2-1001');
    expect(cap.status).toBe('COMPLETED');
    expect(cap.captureId).toBe('CAP-V2-999');
    expect(cap.amountCents).toBe(2900);
    expect(cap.cardBrand).toBe('VISA');
    expect(cap.cardLastDigits).toBe('4242');

    const prodId = await pp.ensureProduct({ name: 'CloudBase', description: 'Cloud DB' });
    expect(prodId).toBe('PROD-CLOUDBASE-1');

    const plan = await pp.createBillingPlan({
      productId: prodId,
      name: 'CloudBase Starter',
      description: 'Starter plan',
      amountCents: 2900,
      interval: 'MONTHLY',
    });
    expect(plan.id).toBe('P-CLOUDBASE-STARTER');

    const sub = await pp.createSubscriptionCheckout({
      planId: plan.id,
      customId: 'cb_org_1__starter__MONTHLY__n1',
      customerEmail: 'owner@acme.dev',
      customerName: 'Acme Owner',
      returnUrl: 'https://cloudbase.example/dashboard/billing?provider=paypal&status=approved',
      cancelUrl: 'https://cloudbase.example/dashboard/billing?provider=paypal&status=cancelled',
    });
    expect(sub.id).toBe('I-SUB-1001');
    expect(sub.url).toContain('paypal.com/webapps/billing/subscriptions');

    const details = await pp.getSubscription('I-SUB-1001');
    expect(details.status).toBe('ACTIVE');
    expect(details.lastPaymentAmountCents).toBe(2900);
    expect(details.currency).toBe('USD');

    await pp.cancelSubscription('I-SUB-1001');
    const refund = await pp.refundSale({ saleId: 'SALE-999', amountCents: 2900 });
    expect(refund.id).toBe('REF-999');
    expect(refund.amount).toBe(2900);
  });

  it('interprets PayPal subscription activation, sale completion, cancellation, and refund webhooks', () => {
    const act = interpretPayPalEvent({
      id: 'WH-EVT-1',
      event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
      resource: { id: 'I-SUB-55', plan_id: 'P-1', custom_id: 'cb_org_7__growth__ANNUAL__abc' },
    });
    expect(act.type).toBe('SUBSCRIPTION_ACTIVATED');
    if (act.type === 'SUBSCRIPTION_ACTIVATED') {
      expect(act.organizationId).toBe('org_7');
      expect(act.planCode).toBe('growth');
      expect(act.interval).toBe('ANNUAL');
    }

    const sale = interpretPayPalEvent({
      id: 'WH-EVT-2',
      event_type: 'PAYMENT.SALE.COMPLETED',
      resource: {
        id: 'SALE-123',
        billing_agreement_id: 'I-SUB-55',
        custom: 'cb_org_7__growth__ANNUAL__abc',
        amount: { total: '986.04', currency: 'USD' },
      },
    });
    expect(sale.type).toBe('SALE_COMPLETED');
    if (sale.type === 'SALE_COMPLETED') {
      expect(sale.amountCents).toBe(98604);
      expect(sale.currency).toBe('USD');
    }

    const canceled = interpretPayPalEvent({
      id: 'WH-EVT-3',
      event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
      resource: { id: 'I-SUB-55' },
    });
    expect(canceled.type).toBe('SUBSCRIPTION_CANCELED');

    const refunded = interpretPayPalEvent({
      id: 'WH-EVT-4',
      event_type: 'PAYMENT.SALE.REFUNDED',
      resource: { id: 'REF-1', sale_id: 'SALE-123', amount: { total: '29.00', currency: 'USD' } },
    });
    expect(refunded.type).toBe('SALE_REFUNDED');
  });

  it('prices DAILY ($1/day) and WEEKLY ($2/week) intervals, verifies+voids cards ($0 settled), and charges vaulted tokens idempotently', async () => {
    const dailyPlan = { monthlyPriceCents: 3000, dailyPriceCents: 100, weeklyPriceCents: null, annualDiscountPercent: 0, isCustomPricing: false };
    const weeklyPlan = { monthlyPriceCents: 800, dailyPriceCents: null, weeklyPriceCents: 200, annualDiscountPercent: 0, isCustomPricing: false };
    expect(priceForInterval(dailyPlan, 'DAILY').amountCents).toBe(100);
    expect(priceForInterval(weeklyPlan, 'WEEKLY').amountCents).toBe(200);
    expect(parseCloudbaseTxRef(buildCloudbaseTxRef('org1', 'daily-test', 'DAILY', 'n1'))).toEqual({
      organizationId: 'org1',
      planCode: 'daily-test',
      interval: 'DAILY',
    });
    expect(parseCloudbaseTxRef(buildCloudbaseTxRef('org1', 'weekly-test', 'WEEKLY', 'n2'))).toEqual({
      organizationId: 'org1',
      planCode: 'weekly-test',
      interval: 'WEEKLY',
    });

    const seenCalls: Array<{ url: string; body?: any; headers?: Record<string, string> }> = [];
    const mockFetch = jest.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body && typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : undefined;
      seenCalls.push({ url, body, headers: init?.headers as Record<string, string> });
      if (url.endsWith('/v1/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'tok_auto', expires_in: 3600 }), { status: 200 });
      }
      if (url.endsWith('/v1/billing/plans')) {
        return new Response(JSON.stringify({ id: 'P-DAILY-1USD', status: 'ACTIVE' }), { status: 201 });
      }
      if (url.endsWith('/v2/checkout/orders/ORD-VERIFY-1/authorize')) {
        return new Response(
          JSON.stringify({
            id: 'ORD-VERIFY-1',
            status: 'COMPLETED',
            payment_source: { card: { name: 'Alex Morgan', brand: 'VISA', last_digits: '4242', expiry: '2029-12' } },
            purchase_units: [{ payments: { authorizations: [{ id: 'AUTH-VOID-1', status: 'CREATED' }] } }],
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/v2/payments/authorizations/AUTH-VOID-1/void')) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/v2/checkout/orders')) {
        return new Response(
          JSON.stringify({
            id: 'ORD-AUTO-1',
            status: 'COMPLETED',
            payment_source: { card: { brand: 'VISA', last_digits: '4242' } },
            purchase_units: [
              {
                payments: {
                  captures: [{ id: 'CAP-AUTO-1', status: 'COMPLETED', amount: { value: '1.00', currency_code: 'USD' } }],
                },
              },
            ],
          }),
          { status: 201 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const pp = new PayPalBilling({
      clientId: 'cid_live',
      clientSecret: 'sec_live',
      webhookId: 'WH_LIVE',
      mode: 'live',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const dailyPpPlan = await pp.createBillingPlan({
      productId: 'PROD-1',
      name: 'CloudBase Daily Auto-Pay',
      description: '$1/day automatic test plan',
      amountCents: 100,
      interval: 'DAILY',
    });
    expect(dailyPpPlan.id).toBe('P-DAILY-1USD');
    const planReq = seenCalls.find((c) => c.url.endsWith('/v1/billing/plans'));
    expect(planReq?.body.billing_cycles[0].frequency.interval_unit).toBe('DAY');
    expect(planReq?.body.billing_cycles[0].pricing_scheme.fixed_price.value).toBe('1.00');

    const verifiedCard = await pp.authorizeAndVoidCardOrder('ORD-VERIFY-1');
    expect(verifiedCard).toMatchObject({ brand: 'VISA', last4: '4242', expiryMonth: 12, expiryYear: 2029, cardholderName: 'Alex Morgan' });
    expect(seenCalls.some((c) => c.url.endsWith('/v2/payments/authorizations/AUTH-VOID-1/void'))).toBe(true);

    const autoCharge = await pp.chargeVaultedPaymentToken({
      vaultTokenId: 'vt_12345',
      amountCents: 100,
      description: 'CloudBase Daily Auto-Renewal',
      customId: 'cb_org1__daily-test__DAILY__auto1',
      idempotencyKey: 'cb-auto-sub1-20261223',
      isSubsequentRenewal: true,
      previousNetworkTransaction: { id: 'NET123456', network: 'VISA', date: '2026-12-22' },
    });
    expect(autoCharge.status).toBe('COMPLETED');
    expect(autoCharge.amountCents).toBe(100);
    const chargeReq = seenCalls.find((c) => c.url.endsWith('/v2/checkout/orders'));
    expect(chargeReq?.headers?.['PayPal-Request-Id']).toBe('cb-auto-sub1-20261223');
    expect(chargeReq?.body.payment_source.card.vault_id).toBe('vt_12345');
    expect(chargeReq?.body.payment_source.card.stored_credential).toMatchObject({
      payment_initiator: 'MERCHANT',
      payment_type: 'RECURRING',
      usage: 'SUBSEQUENT',
      previous_network_transaction_reference: { id: 'NET123456', network: 'VISA', date: '2026-12-22' },
    });
  });
});
