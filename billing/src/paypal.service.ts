import { parseCloudbaseTxRef } from './flutterwave.service';

export interface PayPalConfig {
  clientId?: string;
  clientSecret?: string;
  webhookId?: string;
  mode?: 'sandbox' | 'live';
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export class PayPalBillingError extends Error {
  constructor(
    public readonly code: 'BILLING_UNCONFIGURED' | 'INVALID_SIGNATURE' | 'PAYPAL_ERROR',
    message: string,
    public readonly statusCode = 502,
  ) {
    super(message);
    this.name = 'PayPalBillingError';
  }
}

export interface PayPalWebhookHeaders {
  authAlgo?: string;
  certUrl?: string;
  transmissionId?: string;
  transmissionSig?: string;
  transmissionTime?: string;
}

export interface PayPalWebhookPayload {
  id?: string;
  event_type?: string;
  create_time?: string;
  resource_type?: string;
  resource?: Record<string, any>;
}

export interface PayPalSubscriptionDetails {
  id: string;
  status: string;
  planId: string | null;
  customId: string | null;
  subscriberEmail: string | null;
  amountCents: number | null;
  currency: string;
  startTime: Date | null;
  nextBillingTime: Date | null;
  lastPaymentId: string | null;
  lastPaymentAmountCents: number | null;
  lastPaymentTime: Date | null;
}

export type PayPalBillingInterval = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ANNUAL';

export interface VerifiedCardMetadata {
  vaultTokenId: string | null;
  providerCustomerId: string | null;
  networkTxId: string | null;
  networkTxNetwork: string | null;
  networkTxDate: string | null;
  cardholderName: string | null;
  brand: string;
  last4: string;
  expiryMonth: number | null;
  expiryYear: number | null;
  billingCountry: string | null;
  autoChargeReady: boolean;
}

export type InterpretedPayPalEffect =
  | {
      type: 'SUBSCRIPTION_ACTIVATED';
      eventId: string;
      subscriptionId: string;
      planId?: string;
      customId?: string;
      organizationId?: string;
      planCode?: string;
      interval?: PayPalBillingInterval;
      subscriberEmail?: string;
      activatedAt: Date;
      nextBillingTime?: Date;
    }
  | {
      type: 'SALE_COMPLETED';
      eventId: string;
      saleId: string;
      subscriptionId?: string;
      customId?: string;
      organizationId?: string;
      planCode?: string;
      interval?: PayPalBillingInterval;
      amountCents: number;
      currency: string;
      paidAt: Date;
    }
  | {
      type: 'PAYMENT_FAILED';
      eventId: string;
      subscriptionId?: string;
      customId?: string;
      organizationId?: string;
      planCode?: string;
      amountCents: number;
      currency: string;
      reason: string;
    }
  | {
      type: 'SUBSCRIPTION_CANCELED';
      eventId: string;
      subscriptionId: string;
      canceledAt: Date;
    }
  | {
      type: 'SUBSCRIPTION_SUSPENDED';
      eventId: string;
      subscriptionId: string;
      suspendedAt: Date;
    }
  | {
      type: 'SALE_REFUNDED';
      eventId: string;
      refundId: string;
      saleId?: string;
      amountCents: number;
      currency: string;
      refundedAt: Date;
    }
  | {
      type: 'IGNORED';
      eventType: string;
    };

function toUsdCents(raw: string | number | undefined | null): number {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function parseCardExpiry(expiry: unknown): { month: number | null; year: number | null } {
  if (typeof expiry !== 'string' || !expiry.trim()) return { month: null, year: null };
  // PayPal returns "YYYY-MM" (e.g. "2029-12")
  const iso = expiry.trim().match(/^(\d{4})-(\d{1,2})$/);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]) };
  const slash = expiry.trim().match(/^(\d{1,2})\/(\d{2,4})$/);
  if (slash) {
    const y = Number(slash[2]);
    return { month: Number(slash[1]), year: y < 100 ? 2000 + y : y };
  }
  return { month: null, year: null };
}

export function interpretPayPalEvent(payload: PayPalWebhookPayload): InterpretedPayPalEffect {
  const eventType = String(payload.event_type ?? 'unknown');
  const res = payload.resource ?? {};
  const customId = typeof res.custom_id === 'string' ? res.custom_id : typeof res.custom === 'string' ? res.custom : undefined;
  const parsed = parseCloudbaseTxRef(customId);
  const eventId = String(payload.id ?? `pp_${eventType}_${res.id ?? Date.now()}`);

  if (eventType === 'BILLING.SUBSCRIPTION.ACTIVATED' || eventType === 'BILLING.SUBSCRIPTION.RE-ACTIVATED') {
    const subscriptionId = String(res.id ?? '');
    if (!subscriptionId) return { type: 'IGNORED', eventType };
    return {
      type: 'SUBSCRIPTION_ACTIVATED',
      eventId,
      subscriptionId,
      planId: typeof res.plan_id === 'string' ? res.plan_id : undefined,
      customId,
      organizationId: parsed.organizationId,
      planCode: parsed.planCode,
      interval: parsed.interval,
      subscriberEmail: res.subscriber?.email_address,
      activatedAt: res.start_time ? new Date(res.start_time) : new Date(),
      nextBillingTime: res.billing_info?.next_billing_time ? new Date(res.billing_info.next_billing_time) : undefined,
    };
  }

  if (eventType === 'PAYMENT.SALE.COMPLETED' || eventType === 'PAYMENT.CAPTURE.COMPLETED') {
    const saleId = String(res.id ?? '');
    if (!saleId) return { type: 'IGNORED', eventType };
    const amountObj = res.amount ?? {};
    const amountCents = toUsdCents(amountObj.total ?? amountObj.value);
    const currency = String(amountObj.currency ?? amountObj.currency_code ?? 'USD').toUpperCase();
    return {
      type: 'SALE_COMPLETED',
      eventId,
      saleId,
      subscriptionId: typeof res.billing_agreement_id === 'string' ? res.billing_agreement_id : undefined,
      customId,
      organizationId: parsed.organizationId,
      planCode: parsed.planCode,
      interval: parsed.interval,
      amountCents,
      currency,
      paidAt: res.create_time ? new Date(res.create_time) : new Date(),
    };
  }

  if (eventType === 'BILLING.SUBSCRIPTION.PAYMENT.FAILED' || eventType === 'PAYMENT.CAPTURE.DENIED') {
    const subscriptionId = typeof res.id === 'string' && eventType.startsWith('BILLING.') ? res.id : undefined;
    const lastFailed = res.billing_info?.last_failed_payment?.amount ?? res.amount ?? {};
    return {
      type: 'PAYMENT_FAILED',
      eventId,
      subscriptionId,
      customId,
      organizationId: parsed.organizationId,
      planCode: parsed.planCode,
      amountCents: toUsdCents(lastFailed.value ?? lastFailed.total),
      currency: String(lastFailed.currency_code ?? lastFailed.currency ?? 'USD').toUpperCase(),
      reason:
        res.billing_info?.last_failed_payment?.reason_code ??
        res.status_details?.reason ??
        'PayPal payment failed or was denied',
    };
  }

  if (eventType === 'BILLING.SUBSCRIPTION.CANCELLED' || eventType === 'BILLING.SUBSCRIPTION.EXPIRED') {
    const subscriptionId = String(res.id ?? '');
    if (!subscriptionId) return { type: 'IGNORED', eventType };
    return {
      type: 'SUBSCRIPTION_CANCELED',
      eventId,
      subscriptionId,
      canceledAt: res.status_update_time ? new Date(res.status_update_time) : new Date(),
    };
  }

  if (eventType === 'BILLING.SUBSCRIPTION.SUSPENDED') {
    const subscriptionId = String(res.id ?? '');
    if (!subscriptionId) return { type: 'IGNORED', eventType };
    return {
      type: 'SUBSCRIPTION_SUSPENDED',
      eventId,
      subscriptionId,
      suspendedAt: res.status_update_time ? new Date(res.status_update_time) : new Date(),
    };
  }

  if (eventType === 'PAYMENT.SALE.REFUNDED' || eventType === 'PAYMENT.CAPTURE.REFUNDED') {
    const refundId = String(res.id ?? '');
    if (!refundId) return { type: 'IGNORED', eventType };
    const amountObj = res.amount ?? {};
    const upLink = Array.isArray(res.links)
      ? (res.links.find((l: any) => l.rel === 'up')?.href as string | undefined)
      : undefined;
    const captureIdFromLink = upLink ? upLink.split('/').pop() : undefined;
    return {
      type: 'SALE_REFUNDED',
      eventId,
      refundId,
      saleId: typeof res.sale_id === 'string' ? res.sale_id : captureIdFromLink,
      amountCents: toUsdCents(amountObj.total ?? amountObj.value),
      currency: String(amountObj.currency ?? amountObj.currency_code ?? 'USD').toUpperCase(),
      refundedAt: res.create_time ? new Date(res.create_time) : new Date(),
    };
  }

  return { type: 'IGNORED', eventType };
}

/**
 * Production PayPal REST API v1/v2 USD Billing client.
 * - Uses OAuth2 client_credentials with short-lived token caching.
 * - Uses PayPal Subscriptions API (Products -> Plans -> Hosted Approval Checkout).
 * - Always prices and verifies subscriptions in USD.
 * - Verifies webhook signatures cryptographically through PayPal's verify-webhook-signature endpoint.
 * - Never touches raw card details and never fakes payment success when unconfigured.
 */
export class PayPalBilling {
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private readonly webhookId?: string;
  readonly mode: 'sandbox' | 'live';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private cachedToken?: { accessToken: string; expiresAtMs: number };

  constructor(config: PayPalConfig) {
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.webhookId = config.webhookId;
    this.mode = config.mode === 'live' ? 'live' : 'sandbox';
    this.baseUrl = (
      config.baseUrl ??
      (this.mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com')
    ).replace(/\/$/, '');
    this.fetchFn = config.fetchImpl ?? fetch;
  }

  get isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  get isWebhookConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.webhookId);
  }

  /** Publishable PayPal Client ID for loading the client-side Card Fields / Buttons JS SDK (never returns secret). */
  get clientIdValue(): string | undefined {
    return this.clientId;
  }

  /** Prevent accidental secret serialization in logs, JSON.stringify, or util.inspect. */
  toJSON() {
    return {
      mode: this.mode,
      isConfigured: this.isConfigured,
      isWebhookConfigured: this.isWebhookConfigured,
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return this.toJSON();
  }

  private requireCredentials(): { clientId: string; clientSecret: string } {
    if (!this.clientId || !this.clientSecret) {
      throw new PayPalBillingError(
        'BILLING_UNCONFIGURED',
        'PayPal billing is not configured on this server. Set PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET.',
        503,
      );
    }
    return { clientId: this.clientId, clientSecret: this.clientSecret };
  }

  async getAccessToken(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAtMs > Date.now() + 60_000) {
      return this.cachedToken.accessToken;
    }
    const { clientId, clientSecret } = this.requireCredentials();
    const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const res = await this.fetchFn(`${this.baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: 'grant_type=client_credentials',
    });
    const json = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !json.access_token) {
      const detail = json.error_description || json.error || `HTTP ${res.status}`;
      const isAuthMismatch = res.status === 401 || json.error === 'invalid_client';
      throw new PayPalBillingError(
        'PAYPAL_ERROR',
        isAuthMismatch
          ? `Payment gateway authentication failed (${this.mode} mode): ${detail}. Ensure PAYPAL_MODE matches PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET on the server.`
          : detail,
        isAuthMismatch ? 502 : res.status >= 400 && res.status < 500 ? res.status : 502,
      );
    }
    const expiresInSec = Number(json.expires_in ?? 3000);
    this.cachedToken = {
      accessToken: json.access_token,
      expiresAtMs: Date.now() + expiresInSec * 1000,
    };
    return json.access_token;
  }

  private async request<T>(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
    const token = await this.getAccessToken();
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(init.headers ?? {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (res.status === 204) {
      return {} as T;
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      if (res.status === 401) {
        this.cachedToken = undefined;
      }
      const firstDetail = Array.isArray(json.details) ? json.details[0] : null;
      const detailText = firstDetail?.description
        ? `: ${firstDetail.description}${firstDetail.field ? ` (${firstDetail.field})` : ''}`
        : '';
      throw new PayPalBillingError(
        'PAYPAL_ERROR',
        `${json.message || json.error_description || `PayPal API failed with HTTP ${res.status}`}${detailText}`,
        res.status === 401 ? 502 : res.status >= 400 && res.status < 500 ? res.status : 502,
      );
    }
    return json as T;
  }

  async ensureProduct(params: { name: string; description: string }): Promise<string> {
    const existing = await this.request<{ products?: Array<{ id: string; name: string }> }>(
      '/v1/catalogs/products?page_size=20&page=1',
    );
    const match = (existing.products ?? []).find((p) => p.name === params.name);
    if (match?.id) return match.id;

    const created = await this.request<{ id: string }>('/v1/catalogs/products', {
      method: 'POST',
      body: {
        name: params.name,
        description: params.description,
        type: 'SERVICE',
        category: 'SOFTWARE',
      },
    });
    if (!created.id) {
      throw new PayPalBillingError('PAYPAL_ERROR', 'PayPal did not return a catalog product ID.');
    }
    return created.id;
  }

  async createBillingPlan(params: {
    productId: string;
    name: string;
    description: string;
    amountCents: number;
    interval: PayPalBillingInterval;
  }): Promise<{ id: string; status: string }> {
    const value = (params.amountCents / 100).toFixed(2);
    const intervalUnit =
      params.interval === 'DAILY'
        ? 'DAY'
        : params.interval === 'WEEKLY'
          ? 'WEEK'
          : params.interval === 'ANNUAL'
            ? 'YEAR'
            : 'MONTH';
    const created = await this.request<{ id: string; status: string }>('/v1/billing/plans', {
      method: 'POST',
      body: {
        product_id: params.productId,
        name: params.name,
        description: params.description,
        status: 'ACTIVE',
        billing_cycles: [
          {
            frequency: {
              interval_unit: intervalUnit,
              interval_count: 1,
            },
            tenure_type: 'REGULAR',
            sequence: 1,
            total_cycles: 0,
            pricing_scheme: {
              fixed_price: {
                value,
                currency_code: 'USD',
              },
            },
          },
        ],
        payment_preferences: {
          auto_bill_outstanding: true,
          setup_fee_failure_action: 'CONTINUE',
          payment_failure_threshold: 3,
        },
      },
    });
    if (!created.id) {
      throw new PayPalBillingError('PAYPAL_ERROR', 'PayPal did not return a billing plan ID.');
    }
    return { id: created.id, status: created.status ?? 'ACTIVE' };
  }

  /**
   * Verifies that a cached PayPal billing plan ID exists and is active on the current PayPal
   * environment (prevents stale Sandbox plan IDs from breaking Live mode).
   */
  async getBillingPlan(planId: string): Promise<{ id: string; status: string } | null> {
    try {
      const res = await this.request<{ id?: string; status?: string }>(
        `/v1/billing/plans/${encodeURIComponent(planId)}`,
      );
      if (!res.id) return null;
      return { id: res.id, status: String(res.status ?? 'ACTIVE').toUpperCase() };
    } catch (err) {
      if (err instanceof PayPalBillingError && (err.statusCode === 404 || err.statusCode === 422)) {
        return null;
      }
      throw err;
    }
  }

  async createSubscriptionCheckout(params: {
    planId: string;
    customId: string;
    customerEmail: string;
    customerName?: string;
    returnUrl: string;
    cancelUrl: string;
    brandName?: string;
  }): Promise<{ id: string; url: string; status: string }> {
    const parts = (params.customerName ?? 'Database Orbit Customer').trim().split(/\s+/);
    const givenName = parts[0] || 'Database';
    const surname = parts.slice(1).join(' ') || 'Orbit';

    const created = await this.request<{
      id: string;
      status: string;
      links?: Array<{ href: string; rel: string }>;
    }>('/v1/billing/subscriptions', {
      method: 'POST',
      body: {
        plan_id: params.planId,
        custom_id: params.customId,
        subscriber: {
          name: { given_name: givenName.slice(0, 140), surname: surname.slice(0, 140) },
          email_address: params.customerEmail,
        },
        application_context: {
          brand_name: params.brandName ?? 'Database Orbit',
          locale: 'en-US',
          shipping_preference: 'NO_SHIPPING',
          user_action: 'SUBSCRIBE_NOW',
          payment_method: {
            payer_selected: 'PAYPAL',
            payee_preferred: 'IMMEDIATE_PAYMENT_REQUIRED',
          },
          return_url: params.returnUrl,
          cancel_url: params.cancelUrl,
        },
      },
    });

    const approveLink = (created.links ?? []).find((l) => l.rel === 'approve')?.href;
    if (!created.id || !approveLink) {
      throw new PayPalBillingError('PAYPAL_ERROR', 'PayPal did not return a hosted approval URL.');
    }
    return { id: created.id, url: approveLink, status: created.status ?? 'APPROVAL_PENDING' };
  }

  async getSubscription(subscriptionId: string): Promise<PayPalSubscriptionDetails> {
    const d = await this.request<Record<string, any>>(
      `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`,
    );
    const lastPay = d.billing_info?.last_payment;
    const cycleExec = Array.isArray(d.billing_info?.cycle_executions) ? d.billing_info.cycle_executions[0] : null;
    const lastAmount = lastPay?.amount?.value;
    const currency = String(lastPay?.amount?.currency_code ?? 'USD').toUpperCase();
    return {
      id: String(d.id ?? subscriptionId),
      status: String(d.status ?? 'UNKNOWN').toUpperCase(),
      planId: typeof d.plan_id === 'string' ? d.plan_id : null,
      customId: typeof d.custom_id === 'string' ? d.custom_id : null,
      subscriberEmail: d.subscriber?.email_address ?? null,
      amountCents: lastAmount !== undefined ? toUsdCents(lastAmount) : cycleExec?.total_price?.value ? toUsdCents(cycleExec.total_price.value) : null,
      currency,
      startTime: d.start_time ? new Date(d.start_time) : null,
      nextBillingTime: d.billing_info?.next_billing_time ? new Date(d.billing_info.next_billing_time) : null,
      lastPaymentId: typeof lastPay?.id === 'string' ? lastPay.id : null,
      lastPaymentAmountCents: lastAmount !== undefined ? toUsdCents(lastAmount) : null,
      lastPaymentTime: lastPay?.time ? new Date(lastPay.time) : null,
    };
  }

  async cancelSubscription(subscriptionId: string, reason = 'Canceled by customer from Database Orbit Billing'): Promise<void> {
    await this.request(`/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
      method: 'POST',
      body: { reason },
    });
  }

  async suspendSubscription(subscriptionId: string, reason = 'Paused by customer from Database Orbit Payment Settings'): Promise<void> {
    await this.request(`/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/suspend`, {
      method: 'POST',
      body: { reason },
    });
  }

  async activateSubscription(subscriptionId: string, reason = 'Resumed from Database Orbit Billing'): Promise<void> {
    await this.request(`/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/activate`, {
      method: 'POST',
      body: { reason },
    });
  }

  /**
   * Attempts PayPal Vault v3 setup-token creation ($0 card tokenization for off-session auto-billing).
   * Returns null gracefully when Vault v3 is not enabled on the merchant account (HTTP 403).
   */
  async tryCreateVaultSetupToken(requestId: string): Promise<{ id: string; status: string } | null> {
    try {
      const created = await this.request<{ id?: string; status?: string }>('/v3/vault/setup-tokens', {
        method: 'POST',
        headers: { 'PayPal-Request-Id': requestId },
        body: {
          payment_source: {
            card: {
              verification_method: 'SCA_WHEN_REQUIRED',
            },
          },
        },
      });
      if (!created.id) return null;
      return { id: created.id, status: String(created.status ?? 'CREATED') };
    } catch (err) {
      if (err instanceof PayPalBillingError && (err.statusCode === 403 || err.statusCode === 404)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Exchanges an approved Vault v3 setup token for a permanent reusable payment token ID.
   */
  async createVaultPaymentToken(setupTokenId: string, requestId: string): Promise<VerifiedCardMetadata> {
    const res = await this.request<Record<string, any>>('/v3/vault/payment-tokens', {
      method: 'POST',
      headers: { 'PayPal-Request-Id': requestId },
      body: {
        payment_source: {
          token: {
            id: setupTokenId,
            type: 'SETUP_TOKEN',
          },
        },
      },
    });
    const card = res.payment_source?.card ?? {};
    const exp = parseCardExpiry(card.expiry);
    if (!res.id || !card.last_digits) {
      throw new PayPalBillingError('PAYPAL_ERROR', 'Card vaulting did not return a verified payment token.');
    }
    return {
      vaultTokenId: String(res.id),
      providerCustomerId: typeof res.customer?.id === 'string' ? res.customer.id : null,
      networkTxId: null,
      networkTxNetwork: null,
      networkTxDate: null,
      cardholderName: typeof card.name === 'string' ? card.name : null,
      brand: String(card.brand ?? 'CARD').toUpperCase(),
      last4: String(card.last_digits).slice(-4),
      expiryMonth: exp.month,
      expiryYear: exp.year,
      billingCountry: typeof card.billing_address?.country_code === 'string' ? card.billing_address.country_code : null,
      autoChargeReady: true,
    };
  }

  async deleteVaultPaymentToken(vaultTokenId: string): Promise<void> {
    await this.request(`/v3/vault/payment-tokens/${encodeURIComponent(vaultTokenId)}`, {
      method: 'DELETE',
    }).catch(() => {});
  }

  /**
   * Creates a $1.00 AUTHORIZE order with inline card vaulting (store_in_vault: ON_SUCCESS)
   * and CIT recurring stored_credential so the card is bank-verified AND vaulted for automatic
   * future off-session debits. The $1.00 hold is immediately voided so $0.00 is ever settled.
   */
  async createCardVerificationOrder(
    customId: string,
    requestId: string,
    options?: { includeVaultAttributes?: boolean },
  ): Promise<{ id: string; status: string }> {
    const baseBody = {
      intent: 'AUTHORIZE',
      purchase_units: [
        {
          custom_id: customId,
          description: 'Database Orbit Card Verification ($0.00 settled)',
          amount: {
            currency_code: 'USD',
            value: '1.00',
          },
        },
      ],
      application_context: {
        brand_name: 'Database Orbit',
        shipping_preference: 'NO_SHIPPING',
      },
    };

    const withVaultBody = {
      intent: 'AUTHORIZE',
      purchase_units: baseBody.purchase_units,
      payment_source: {
        card: {
          stored_credential: {
            payment_initiator: 'CUSTOMER',
            payment_type: 'RECURRING',
            usage: 'FIRST',
          },
          attributes: {
            verification: {
              method: 'SCA_WHEN_REQUIRED',
            },
            vault: {
              store_in_vault: 'ON_SUCCESS',
            },
          },
        },
      },
    };

    const includeVault = options?.includeVaultAttributes !== false;
    let created: { id?: string; status?: string };
    if (includeVault) {
      try {
        created = await this.request<{ id?: string; status?: string }>('/v2/checkout/orders', {
          method: 'POST',
          headers: { 'PayPal-Request-Id': requestId },
          body: withVaultBody,
        });
      } catch (err) {
        // Graceful fallback only if vault attributes are rejected by an upstream policy
        if (err instanceof PayPalBillingError && (err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 422)) {
          created = await this.request<{ id?: string; status?: string }>('/v2/checkout/orders', {
            method: 'POST',
            headers: { 'PayPal-Request-Id': `${requestId}-fb` },
            body: baseBody,
          });
        } else {
          throw err;
        }
      }
    } else {
      created = await this.request<{ id?: string; status?: string }>('/v2/checkout/orders', {
        method: 'POST',
        headers: { 'PayPal-Request-Id': requestId },
        body: baseBody,
      });
    }
    if (!created.id) {
      throw new PayPalBillingError('PAYPAL_ERROR', 'Could not initialize card verification session.');
    }
    return { id: created.id, status: String(created.status ?? 'CREATED') };
  }

  /**
   * Authorizes a $1.00 verification order via bank rails, extracts masked card metadata + permanent vault token
   * + Visa/Mastercard network_transaction_reference, and IMMEDIATELY voids the $1.00 hold ($0.00 settled).
   */
  async authorizeAndVoidCardOrder(orderId: string): Promise<VerifiedCardMetadata> {
    const res = await this.request<Record<string, any>>(
      `/v2/checkout/orders/${encodeURIComponent(orderId)}/authorize`,
      { method: 'POST', body: {} },
    );
    const unit = Array.isArray(res.purchase_units) ? res.purchase_units[0] : null;
    const authorization = Array.isArray(unit?.payments?.authorizations) ? unit.payments.authorizations[0] : null;
    const authId = typeof authorization?.id === 'string' ? authorization.id : null;
    const status = String(authorization?.status ?? res.status ?? 'UNKNOWN').toUpperCase();

    if (authId) {
      // Immediately release the $1.00 hold so $0.00 is ever captured/settled
      await this.request(`/v2/payments/authorizations/${encodeURIComponent(authId)}/void`, {
        method: 'POST',
        body: {},
      }).catch(() => {});
    }

    if (status !== 'CREATED' && status !== 'COMPLETED' && status !== 'CAPTURED' && status !== 'PENDING') {
      throw new PayPalBillingError(
        'PAYPAL_ERROR',
        `Card verification was declined by the issuing bank (status: ${status}).`,
        402,
      );
    }

    const card = res.payment_source?.card ?? {};
    const exp = parseCardExpiry(card.expiry);
    const vaultId = typeof card.attributes?.vault?.id === 'string' ? card.attributes.vault.id : null;
    const customerId = typeof card.attributes?.vault?.customer?.id === 'string' ? card.attributes.vault.customer.id : null;
    const netRef = authorization?.network_transaction_reference ?? {};

    return {
      vaultTokenId: vaultId,
      providerCustomerId: customerId,
      networkTxId: typeof netRef.id === 'string' ? netRef.id : null,
      networkTxNetwork: typeof netRef.network === 'string' ? netRef.network : null,
      networkTxDate: typeof netRef.date === 'string' ? netRef.date : null,
      cardholderName: typeof card.name === 'string' ? card.name : null,
      brand: String(card.brand ?? 'CARD').toUpperCase(),
      last4: String(card.last_digits ?? '0000').slice(-4),
      expiryMonth: exp.month,
      expiryYear: exp.year,
      billingCountry: typeof card.billing_address?.country_code === 'string' ? card.billing_address.country_code : null,
      autoChargeReady: Boolean(vaultId),
    };
  }

  /**
   * Executes an off-session merchant-initiated (MIT) automatic recurring USD card debit
   * using the saved PayPal vault_id and initial Visa/Mastercard network_transaction_reference.
   * Uses PayPal-Request-Id idempotency so retries never double-charge a billing cycle.
   */
  async chargeVaultedPaymentToken(params: {
    vaultTokenId: string;
    amountCents: number;
    description: string;
    customId: string;
    idempotencyKey: string;
    isSubsequentRenewal?: boolean;
    returnUrl?: string;
    cancelUrl?: string;
    previousNetworkTransaction?: { id?: string | null; network?: string | null; date?: string | null };
  }): Promise<{
    orderId: string;
    captureId: string;
    status: string;
    payerActionUrl?: string | null;
    amountCents: number;
    currency: string;
    cardBrand: string | null;
    cardLastDigits: string | null;
    networkTxId?: string | null;
    networkTxNetwork?: string | null;
    networkTxDate?: string | null;
    paidAt: Date;
  }> {
    const value = (params.amountCents / 100).toFixed(2);
    const prevNet =
      params.previousNetworkTransaction?.id && params.previousNetworkTransaction?.network
        ? {
            id: params.previousNetworkTransaction.id,
            network: params.previousNetworkTransaction.network,
            ...(params.previousNetworkTransaction.date ? { date: params.previousNetworkTransaction.date } : {}),
          }
        : undefined;

    const useMerchantInitiated = params.isSubsequentRenewal !== false;
    const cardSource: Record<string, unknown> = {
      vault_id: params.vaultTokenId,
      stored_credential: useMerchantInitiated
        ? {
            payment_initiator: 'MERCHANT',
            payment_type: 'RECURRING',
            usage: 'SUBSEQUENT',
            ...(prevNet ? { previous_network_transaction_reference: prevNet } : {}),
          }
        : {
            payment_initiator: 'CUSTOMER',
            payment_type: 'RECURRING',
            usage: 'SUBSEQUENT',
            ...(prevNet ? { previous_network_transaction_reference: prevNet } : {}),
          },
      ...(params.returnUrl && params.cancelUrl
        ? {
            experience_context: {
              return_url: params.returnUrl,
              cancel_url: params.cancelUrl,
            },
          }
        : {}),
    };

    let res = await this.request<Record<string, any>>('/v2/checkout/orders', {
      method: 'POST',
      headers: { 'PayPal-Request-Id': params.idempotencyKey },
      body: {
        intent: 'CAPTURE',
        purchase_units: [
          {
            custom_id: params.customId,
            description: params.description.slice(0, 127),
            amount: {
              currency_code: 'USD',
              value,
            },
          },
        ],
        payment_source: {
          card: cardSource,
        },
      },
    });

    // If PayPal returned APPROVED without immediate capture, capture immediately
    if (String(res.status ?? '').toUpperCase() === 'APPROVED' && res.id) {
      res = await this.request<Record<string, any>>(
        `/v2/checkout/orders/${encodeURIComponent(String(res.id))}/capture`,
        { method: 'POST', body: {} },
      );
    }

    const unit = Array.isArray(res.purchase_units) ? res.purchase_units[0] : null;
    const capture = Array.isArray(unit?.payments?.captures) ? unit.payments.captures[0] : null;
    const status = String(capture?.status ?? res.status ?? 'UNKNOWN').toUpperCase();
    const amountObj = capture?.amount ?? unit?.amount ?? {};
    const card = res.payment_source?.card;
    const netRef = capture?.network_transaction_reference ?? {};
    const links = Array.isArray(res.links) ? (res.links as Array<{ rel?: string; href?: string }>) : [];
    const payerActionUrl = links.find((l) => l.rel === 'payer-action' || l.rel === 'approve')?.href ?? null;
    return {
      orderId: String(res.id ?? params.idempotencyKey),
      captureId: String(capture?.id ?? res.id ?? params.idempotencyKey),
      status,
      payerActionUrl,
      amountCents: toUsdCents(amountObj.value) || params.amountCents,
      currency: String(amountObj.currency_code ?? 'USD').toUpperCase(),
      cardBrand: card?.brand ?? null,
      cardLastDigits: card?.last_digits ?? null,
      networkTxId: typeof netRef.id === 'string' ? netRef.id : null,
      networkTxNetwork: typeof netRef.network === 'string' ? netRef.network : null,
      networkTxDate: typeof netRef.date === 'string' ? netRef.date : null,
      paidAt: capture?.create_time ? new Date(capture.create_time) : new Date(),
    };
  }

  /**
   * Creates a PayPal Orders v2 USD checkout order for the embedded PCI-compliant Card Fields UI.
   * Requests inline card vaulting (store_in_vault: ON_SUCCESS) + CIT recurring stored_credential
   * so one card entry automatically enables hands-free recurring daily/weekly/monthly debits.
   */
  async createOrder(params: {
    amountCents: number;
    description: string;
    customId: string;
    vaultForRecurring?: boolean;
    requestId?: string;
  }): Promise<{ id: string; status: string }> {
    const value = (params.amountCents / 100).toFixed(2);
    const reqId = params.requestId || `cb-ord-${params.customId.replace(/[^A-Za-z0-9_-]/g, '').slice(-48)}-${Date.now().toString(36)}`;
    const baseBody = {
      intent: 'CAPTURE',
      purchase_units: [
        {
          custom_id: params.customId,
          description: params.description.slice(0, 127),
          amount: {
            currency_code: 'USD',
            value,
          },
        },
      ],
      application_context: {
        brand_name: 'Database Orbit',
        shipping_preference: 'NO_SHIPPING',
        user_action: 'PAY_NOW',
      },
    };

    const shouldVault = params.vaultForRecurring !== false;
    const vaultBody = {
      intent: 'CAPTURE',
      purchase_units: baseBody.purchase_units,
      payment_source: {
        card: {
          stored_credential: {
            payment_initiator: 'CUSTOMER',
            payment_type: 'RECURRING',
            usage: 'FIRST',
          },
          attributes: {
            verification: {
              method: 'SCA_WHEN_REQUIRED',
            },
            vault: {
              store_in_vault: 'ON_SUCCESS',
            },
          },
        },
      },
    };

    let created: { id?: string; status?: string };
    if (shouldVault) {
      try {
        created = await this.request<{ id?: string; status?: string }>('/v2/checkout/orders', {
          method: 'POST',
          headers: { 'PayPal-Request-Id': reqId },
          body: vaultBody,
        });
      } catch (err) {
        if (err instanceof PayPalBillingError && (err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 422)) {
          created = await this.request<{ id?: string; status?: string }>('/v2/checkout/orders', {
            method: 'POST',
            headers: { 'PayPal-Request-Id': `${reqId}-fb` },
            body: baseBody,
          });
        } else {
          throw err;
        }
      }
    } else {
      created = await this.request<{ id?: string; status?: string }>('/v2/checkout/orders', {
        method: 'POST',
        headers: { 'PayPal-Request-Id': reqId },
        body: baseBody,
      });
    }

    if (!created.id) {
      throw new PayPalBillingError('PAYPAL_ERROR', 'PayPal did not return an order ID.');
    }
    return { id: created.id, status: String(created.status ?? 'CREATED') };
  }

  /**
   * Captures an approved PayPal Orders v2 order server-side and returns verified USD capture metadata,
   * vaulted card token ID (for automatic recurring debits), and Visa/Mastercard network_transaction_reference.
   */
  async captureOrder(orderId: string): Promise<{
    orderId: string;
    captureId: string;
    status: string;
    customId: string | null;
    amountCents: number;
    currency: string;
    payerEmail: string | null;
    cardBrand: string | null;
    cardLastDigits: string | null;
    cardholderName: string | null;
    cardExpiryMonth: number | null;
    cardExpiryYear: number | null;
    vaultTokenId: string | null;
    providerCustomerId: string | null;
    networkTxId: string | null;
    networkTxNetwork: string | null;
    networkTxDate: string | null;
    paidAt: Date;
  }> {
    const res = await this.request<Record<string, any>>(
      `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
      { method: 'POST', body: {} },
    );
    const unit = Array.isArray(res.purchase_units) ? res.purchase_units[0] : null;
    const capture = Array.isArray(unit?.payments?.captures) ? unit.payments.captures[0] : null;
    const status = String(capture?.status ?? res.status ?? 'UNKNOWN').toUpperCase();
    const amountObj = capture?.amount ?? unit?.amount ?? {};
    const card = res.payment_source?.card;
    const exp = parseCardExpiry(card?.expiry);
    const vaultId = typeof card?.attributes?.vault?.id === 'string' ? card.attributes.vault.id : null;
    const customerId = typeof card?.attributes?.vault?.customer?.id === 'string' ? card.attributes.vault.customer.id : null;
    const netRef = capture?.network_transaction_reference ?? {};
    return {
      orderId: String(res.id ?? orderId),
      captureId: String(capture?.id ?? res.id ?? orderId),
      status,
      customId: typeof capture?.custom_id === 'string' ? capture.custom_id : typeof unit?.custom_id === 'string' ? unit.custom_id : null,
      amountCents: toUsdCents(amountObj.value),
      currency: String(amountObj.currency_code ?? 'USD').toUpperCase(),
      payerEmail: res.payer?.email_address ?? null,
      cardBrand: card?.brand ?? null,
      cardLastDigits: card?.last_digits ?? null,
      cardholderName: typeof card?.name === 'string' ? card.name : null,
      cardExpiryMonth: exp.month,
      cardExpiryYear: exp.year,
      vaultTokenId: vaultId,
      providerCustomerId: customerId,
      networkTxId: typeof netRef.id === 'string' ? netRef.id : null,
      networkTxNetwork: typeof netRef.network === 'string' ? netRef.network : null,
      networkTxDate: typeof netRef.date === 'string' ? netRef.date : null,
      paidAt: capture?.create_time ? new Date(capture.create_time) : new Date(),
    };
  }

  async refundSale(params: { saleId: string; amountCents?: number; reason?: string }): Promise<{ id: string; amount: number; status: string }> {
    // Try Orders v2 Capture refund first, falling back to Subscriptions v1 Sale refund
    try {
      const v2Body =
        params.amountCents !== undefined
          ? { amount: { value: (params.amountCents / 100).toFixed(2), currency_code: 'USD' }, note_to_payer: params.reason }
          : params.reason
            ? { note_to_payer: params.reason }
            : {};
      const v2Res = await this.request<{ id?: string; amount?: { value?: string }; status?: string }>(
        `/v2/payments/captures/${encodeURIComponent(params.saleId)}/refund`,
        { method: 'POST', body: v2Body },
      );
      return {
        id: String(v2Res.id ?? `pp_ref_${params.saleId}`),
        amount: v2Res.amount?.value ? toUsdCents(v2Res.amount.value) : (params.amountCents ?? 0),
        status: String(v2Res.status ?? 'COMPLETED').toLowerCase(),
      };
    } catch {
      const body =
        params.amountCents !== undefined
          ? { amount: { total: (params.amountCents / 100).toFixed(2), currency: 'USD' }, reason: params.reason }
          : { reason: params.reason };
      const res = await this.request<{ id?: string; amount?: { total?: string }; state?: string }>(
        `/v1/payments/sale/${encodeURIComponent(params.saleId)}/refund`,
        { method: 'POST', body },
      );
      return {
        id: String(res.id ?? `pp_ref_${params.saleId}`),
        amount: res.amount?.total ? toUsdCents(res.amount.total) : (params.amountCents ?? 0),
        status: String(res.state ?? 'completed'),
      };
    }
  }

  async verifyWebhookSignature(headers: PayPalWebhookHeaders, webhookEvent: unknown): Promise<void> {
    if (!this.webhookId) {
      throw new PayPalBillingError(
        'BILLING_UNCONFIGURED',
        'PAYPAL_WEBHOOK_ID is not configured on this server.',
        503,
      );
    }
    if (
      !headers.authAlgo ||
      !headers.certUrl ||
      !headers.transmissionId ||
      !headers.transmissionSig ||
      !headers.transmissionTime
    ) {
      throw new PayPalBillingError('INVALID_SIGNATURE', 'Missing required PayPal webhook signature headers.', 400);
    }

    // Strict SSRF & certificate-origin defense before delegating signature verification
    let parsedCertUrl: URL;
    try {
      parsedCertUrl = new URL(headers.certUrl);
    } catch {
      throw new PayPalBillingError('INVALID_SIGNATURE', 'Invalid PayPal webhook certificate URL.', 400);
    }
    const allowedCertHosts =
      this.mode === 'live'
        ? new Set(['api.paypal.com', 'api-m.paypal.com'])
        : new Set(['api.sandbox.paypal.com', 'api-m.sandbox.paypal.com', 'api.paypal.com', 'api-m.paypal.com']);
    if (parsedCertUrl.protocol !== 'https:' || !allowedCertHosts.has(parsedCertUrl.hostname.toLowerCase())) {
      throw new PayPalBillingError('INVALID_SIGNATURE', 'Untrusted PayPal webhook certificate host.', 400);
    }
    const res = await this.request<{ verification_status?: string }>('/v1/notifications/verify-webhook-signature', {
      method: 'POST',
      body: {
        auth_algo: headers.authAlgo,
        cert_url: headers.certUrl,
        transmission_id: headers.transmissionId,
        transmission_sig: headers.transmissionSig,
        transmission_time: headers.transmissionTime,
        webhook_id: this.webhookId,
        webhook_event: webhookEvent,
      },
    });
    if (res.verification_status !== 'SUCCESS') {
      throw new PayPalBillingError(
        'INVALID_SIGNATURE',
        `PayPal webhook signature verification failed (${res.verification_status ?? 'FAILURE'}).`,
        400,
      );
    }
  }
}
