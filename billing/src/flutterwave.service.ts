import { timingSafeEqual } from 'crypto';

export interface FlutterwaveConfig {
  secretKey?: string;
  publicKey?: string;
  webhookSecretHash?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export class FlutterwaveBillingError extends Error {
  constructor(
    public readonly code: 'BILLING_UNCONFIGURED' | 'INVALID_SIGNATURE' | 'FLUTTERWAVE_ERROR',
    message: string,
    public readonly statusCode = 502,
  ) {
    super(message);
    this.name = 'FlutterwaveBillingError';
  }
}

export interface FlutterwavePlanResult {
  id: string;
  name: string;
  amount: number;
  interval: string;
  currency: string;
  planToken?: string;
}

export interface FlutterwaveCheckoutResult {
  url: string;
  txRef: string;
}

export interface FlutterwaveVerifiedTransaction {
  id: string;
  txRef: string;
  flwRef: string | null;
  status: string;
  amount: number;
  amountCents: number;
  currency: string;
  customerEmail: string | null;
  customerName: string | null;
  meta: Record<string, unknown>;
  createdAt: Date;
}

export interface FlutterwaveWebhookPayload {
  event?: string;
  'event.type'?: string;
  data?: {
    id?: number | string;
    tx_ref?: string;
    flw_ref?: string;
    amount?: number;
    charged_amount?: number;
    currency?: string;
    status?: string;
    payment_type?: string;
    created_at?: string;
    customer?: { id?: number | string; email?: string; name?: string };
    meta?: Record<string, unknown>;
    plan?: { id?: number | string; name?: string; amount?: number; interval?: string };
  };
  meta_data?: Record<string, unknown>;
}

export type InterpretedFlutterwaveEffect =
  | {
      type: 'CHARGE_SUCCEEDED';
      eventId: string;
      transactionId: string;
      txRef: string;
      flwRef?: string;
      amountCents: number;
      currency: string;
      customerEmail?: string;
      organizationId?: string;
      planCode?: string;
      interval?: 'MONTHLY' | 'ANNUAL';
      paidAt: Date;
    }
  | {
      type: 'CHARGE_FAILED';
      eventId: string;
      transactionId: string;
      txRef: string;
      amountCents: number;
      currency: string;
      customerEmail?: string;
      organizationId?: string;
      planCode?: string;
      reason: string;
    }
  | {
      type: 'SUBSCRIPTION_CANCELED';
      eventId: string;
      subscriptionId?: string;
      customerEmail?: string;
      canceledAt: Date;
    }
  | {
      type: 'IGNORED';
      eventType: string;
    };

export function parseCloudbaseTxRef(txRef: string | undefined): {
  organizationId?: string;
  planCode?: string;
  interval?: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ANNUAL';
} {
  if (!txRef || !txRef.startsWith('cb_')) return {};
  // Format: cb_<orgId>__<planCode>__<DAILY|WEEKLY|MONTHLY|ANNUAL>__<nonce>
  const parts = txRef.slice(3).split('__');
  if (parts.length < 3) return {};
  const [organizationId, planCode, rawInterval] = parts;
  const interval =
    rawInterval === 'DAILY' || rawInterval === 'WEEKLY' || rawInterval === 'MONTHLY' || rawInterval === 'ANNUAL'
      ? rawInterval
      : undefined;
  return {
    organizationId: organizationId || undefined,
    planCode: planCode || undefined,
    interval,
  };
}

export function buildCloudbaseTxRef(
  organizationId: string,
  planCode: string,
  interval: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ANNUAL',
  nonce: string,
): string {
  return `cb_${organizationId}__${planCode}__${interval}__${nonce}`;
}

export function interpretFlutterwaveEvent(payload: FlutterwaveWebhookPayload): InterpretedFlutterwaveEffect {
  const eventType = payload.event ?? payload['event.type'] ?? 'unknown';
  const data = payload.data ?? {};
  const meta = { ...(payload.meta_data ?? {}), ...(data.meta ?? {}) };
  const parsedRef = parseCloudbaseTxRef(data.tx_ref);

  const organizationId = (meta.organizationId as string | undefined) ?? parsedRef.organizationId;
  const planCode = (meta.planCode as string | undefined) ?? parsedRef.planCode;
  const rawInterval =
    meta.interval === 'ANNUAL' || meta.interval === 'MONTHLY'
      ? (meta.interval as 'MONTHLY' | 'ANNUAL')
      : parsedRef.interval;
  const interval: 'MONTHLY' | 'ANNUAL' | undefined =
    rawInterval === 'ANNUAL' ? 'ANNUAL' : rawInterval === 'MONTHLY' ? 'MONTHLY' : undefined;

  if (eventType === 'charge.completed') {
    const txId = String(data.id ?? data.tx_ref ?? '');
    const txRef = String(data.tx_ref ?? '');
    const amountNum = Number(data.amount ?? data.charged_amount ?? 0);
    const amountCents = Math.round(amountNum * 100);
    const currency = String(data.currency ?? 'USD').toUpperCase();
    const status = String(data.status ?? '').toLowerCase();
    const eventId = `flw_charge_${txId}_${status}`;

    if (status === 'successful') {
      return {
        type: 'CHARGE_SUCCEEDED',
        eventId,
        transactionId: txId,
        txRef,
        flwRef: data.flw_ref,
        amountCents,
        currency,
        customerEmail: data.customer?.email,
        organizationId,
        planCode,
        interval,
        paidAt: data.created_at ? new Date(data.created_at) : new Date(),
      };
    }

    return {
      type: 'CHARGE_FAILED',
      eventId,
      transactionId: txId,
      txRef,
      amountCents,
      currency,
      customerEmail: data.customer?.email,
      organizationId,
      planCode,
      reason: `Flutterwave charge status: ${status || 'failed'}`,
    };
  }

  if (eventType === 'subscription.cancelled') {
    const subId = data.id !== undefined ? String(data.id) : undefined;
    return {
      type: 'SUBSCRIPTION_CANCELED',
      eventId: `flw_sub_cancel_${subId ?? data.customer?.email ?? Date.now()}`,
      subscriptionId: subId,
      customerEmail: data.customer?.email,
      canceledAt: new Date(),
    };
  }

  return { type: 'IGNORED', eventType };
}

/**
 * Production Flutterwave v3 USD billing client.
 * - Uses hosted Flutterwave Checkout (never touches raw card numbers).
 * - Always prices and verifies transactions in USD.
 * - Verifies webhook `verif-hash` with constant-time comparison.
 * - Never fakes checkout success when unconfigured.
 */
export class FlutterwaveBilling {
  private readonly secretKey?: string;
  private readonly publicKey?: string;
  private readonly webhookSecretHash?: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(config: FlutterwaveConfig) {
    this.secretKey = config.secretKey;
    this.publicKey = config.publicKey;
    this.webhookSecretHash = config.webhookSecretHash;
    this.baseUrl = (config.baseUrl ?? 'https://api.flutterwave.com/v3').replace(/\/$/, '');
    this.fetchFn = config.fetchImpl ?? fetch;
  }

  get isConfigured(): boolean {
    return Boolean(this.secretKey);
  }

  get isWebhookConfigured(): boolean {
    return Boolean(this.webhookSecretHash);
  }

  get publicKeyValue(): string | undefined {
    return this.publicKey;
  }

  private requireSecret(): string {
    if (!this.secretKey) {
      throw new FlutterwaveBillingError(
        'BILLING_UNCONFIGURED',
        'Flutterwave billing is not configured on this server. Set FLUTTERWAVE_SECRET_KEY and FLUTTERWAVE_WEBHOOK_SECRET_HASH.',
        503,
      );
    }
    return this.secretKey;
  }

  private async request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const key = this.requireSecret();
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as { status?: string; message?: string; data?: T };
    if (!res.ok || json.status === 'error') {
      throw new FlutterwaveBillingError(
        'FLUTTERWAVE_ERROR',
        json.message || `Flutterwave API request failed (${res.status}).`,
        res.status >= 400 && res.status < 600 ? res.status : 502,
      );
    }
    return json.data as T;
  }

  verifyWebhookSignature(verifHashHeader: string | undefined): boolean {
    if (!this.webhookSecretHash) {
      throw new FlutterwaveBillingError(
        'BILLING_UNCONFIGURED',
        'FLUTTERWAVE_WEBHOOK_SECRET_HASH is not configured; refusing unverified webhook.',
        503,
      );
    }
    if (!verifHashHeader) {
      throw new FlutterwaveBillingError('INVALID_SIGNATURE', 'Missing verif-hash webhook header.', 400);
    }
    const expected = Buffer.from(this.webhookSecretHash, 'utf8');
    const provided = Buffer.from(verifHashHeader, 'utf8');
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      throw new FlutterwaveBillingError('INVALID_SIGNATURE', 'Flutterwave webhook verif-hash verification failed.', 400);
    }
    return true;
  }

  async createPaymentPlan(params: {
    name: string;
    amountCents: number;
    interval: 'MONTHLY' | 'ANNUAL';
  }): Promise<FlutterwavePlanResult> {
    const amountUsd = Number((params.amountCents / 100).toFixed(2));
    const data = await this.request<{
      id: number | string;
      name: string;
      amount: number;
      interval: string;
      currency: string;
      plan_token?: string;
    }>('/payment-plans', {
      method: 'POST',
      body: {
        name: params.name,
        amount: amountUsd,
        interval: params.interval === 'ANNUAL' ? 'yearly' : 'monthly',
        currency: 'USD',
      },
    });
    return {
      id: String(data.id),
      name: data.name,
      amount: data.amount,
      interval: data.interval,
      currency: data.currency,
      planToken: data.plan_token,
    };
  }

  async createCheckoutLink(params: {
    txRef: string;
    amountCents: number;
    customerEmail: string;
    customerName: string;
    organizationId: string;
    planCode: string;
    planName: string;
    interval: 'MONTHLY' | 'ANNUAL';
    paymentPlanId?: string;
    redirectUrl: string;
    logoUrl?: string;
  }): Promise<FlutterwaveCheckoutResult> {
    const amountUsd = Number((params.amountCents / 100).toFixed(2));
    const data = await this.request<{ link?: string }>('/payments', {
      method: 'POST',
      body: {
        tx_ref: params.txRef,
        amount: amountUsd,
        currency: 'USD',
        redirect_url: params.redirectUrl,
        payment_options: 'card,applepay,googlepay,banktransfer',
        ...(params.paymentPlanId ? { payment_plan: params.paymentPlanId } : {}),
        customer: {
          email: params.customerEmail,
          name: params.customerName,
        },
        meta: {
          organizationId: params.organizationId,
          planCode: params.planCode,
          interval: params.interval,
        },
        customizations: {
          title: 'CloudBase',
          description: `CloudBase ${params.planName} Plan (${params.interval === 'ANNUAL' ? 'Annual' : 'Monthly'} · USD)`,
          ...(params.logoUrl ? { logo: params.logoUrl } : {}),
        },
      },
    });
    if (!data?.link) {
      throw new FlutterwaveBillingError('FLUTTERWAVE_ERROR', 'Flutterwave did not return a hosted checkout link.', 502);
    }
    return { url: data.link, txRef: params.txRef };
  }

  async verifyTransaction(transactionId: string): Promise<FlutterwaveVerifiedTransaction> {
    const data = await this.request<{
      id: number | string;
      tx_ref: string;
      flw_ref?: string;
      status: string;
      amount: number;
      currency: string;
      customer?: { email?: string; name?: string };
      meta?: Record<string, unknown>;
      created_at?: string;
    }>(`/transactions/${encodeURIComponent(transactionId)}/verify`);

    return {
      id: String(data.id),
      txRef: data.tx_ref,
      flwRef: data.flw_ref ?? null,
      status: String(data.status ?? '').toLowerCase(),
      amount: Number(data.amount ?? 0),
      amountCents: Math.round(Number(data.amount ?? 0) * 100),
      currency: String(data.currency ?? 'USD').toUpperCase(),
      customerEmail: data.customer?.email ?? null,
      customerName: data.customer?.name ?? null,
      meta: data.meta ?? {},
      createdAt: data.created_at ? new Date(data.created_at) : new Date(),
    };
  }

  async cancelSubscription(subscriptionId: string): Promise<{ canceled: boolean }> {
    await this.request(`/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
      method: 'PUT',
    });
    return { canceled: true };
  }

  async findActiveSubscriptionByEmail(email: string): Promise<string | null> {
    const list = await this.request<Array<{ id: number | string; status: string }>>(
      `/subscriptions?email=${encodeURIComponent(email)}&status=active`,
    ).catch(() => []);
    if (!Array.isArray(list) || list.length === 0) return null;
    return String(list[0].id);
  }

  async createRefund(params: { transactionId: string; amountCents?: number }): Promise<{ id: string; amount: number; status: string }> {
    const body = params.amountCents !== undefined ? { amount: Number((params.amountCents / 100).toFixed(2)) } : {};
    const data = await this.request<{ id: number | string; amount_refunded?: number; status?: string }>(
      `/transactions/${encodeURIComponent(params.transactionId)}/refund`,
      { method: 'POST', body },
    );
    return {
      id: String(data.id),
      amount: Math.round(Number(data.amount_refunded ?? (params.amountCents ? params.amountCents / 100 : 0)) * 100),
      status: data.status ?? 'completed',
    };
  }
}
