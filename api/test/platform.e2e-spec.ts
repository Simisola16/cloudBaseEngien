import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { INestApplication, RequestMethod, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import Stripe from 'stripe';
import cookieParser from 'cookie-parser';
import { generateMfaToken } from '@cloudbase/auth';
import { loadConfig } from '@cloudbase/config';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/common/prisma.service';
import { AppConfigService } from '../src/common/config.service';
import { createInMemoryPrisma } from './in-memory-prisma';

const STRIPE_WEBHOOK_SECRET = 'whsec_test_cloudbase_e2e_secret';
const FLUTTERWAVE_WEBHOOK_HASH = 'flw_wh_test_cloudbase_e2e_hash';

describe('Cloudbase Control Plane API (E2E)', () => {
  let app: INestApplication;
  let db: ReturnType<typeof createInMemoryPrisma>;
  let configService: AppConfigService;

  beforeAll(async () => {
    process.env.APP_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
    process.env.AUTH_SECRET = 'test-auth-secret-minimum-32-characters-long';
    process.env.ENCRYPTION_MASTER_KEY = 'test-master-key-minimum-32-characters-long';
    process.env.STRIPE_SECRET_KEY = 'sk_test_cloudbase_e2e';
    process.env.STRIPE_WEBHOOK_SECRET = STRIPE_WEBHOOK_SECRET;
    process.env.PAYMENT_PROVIDER = 'paypal';
    process.env.PAYPAL_MODE = 'sandbox';
    process.env.PAYPAL_CLIENT_ID = 'paypal_test_client_id';
    process.env.PAYPAL_CLIENT_SECRET = 'paypal_test_client_secret';
    process.env.PAYPAL_WEBHOOK_ID = 'WH_PAYPAL_E2E_1';
    process.env.FLUTTERWAVE_SECRET_KEY = 'FLWSECK_TEST-cloudbase-e2e';
    process.env.FLUTTERWAVE_WEBHOOK_SECRET_HASH = FLUTTERWAVE_WEBHOOK_HASH;

    db = createInMemoryPrisma();
    configService = new AppConfigService(loadConfig(process.env));

    // Seed baseline plans & providers into in-memory DB
    await db.subscriptionPlan.create({
      data: {
        code: 'starter',
        name: 'Starter',
        monthlyPriceCents: 2900,
        annualDiscountPercent: 17,
        isCustomPricing: false,
        isActive: true,
        isPublic: true,
        sortOrder: 1,
        entitlements: {
          maxDatabaseInstances: 1,
          includedStorageGb: 10,
          includedTransferGb: 100,
          features: ['1 database instance'],
          backups: 'DAILY_WHERE_SUPPORTED',
          monitoring: 'BASIC',
          support: 'COMMUNITY',
          teamCollaboration: false,
          highAvailabilityOptions: false,
        },
        overageRates: { storagePerGbCents: 30, transferPerGbCents: 9, extraInstanceCents: 1500 },
        providerMappings: [
          { providerCode: 'mongodb-atlas', engine: 'MONGODB', providerTier: 'M10', estimatedMonthlyCostCents: 5700, storageGb: 10 },
          { providerCode: 'supabase', engine: 'POSTGRESQL', providerTier: 'micro', estimatedMonthlyCostCents: 1000, storageGb: 8 },
        ],
      },
    });

    const atlas = await db.provider.create({
      data: { code: 'mongodb-atlas', name: 'MongoDB Atlas', kind: 'DATABASE', isEnabled: true, healthStatus: 'HEALTHY', supportedProducts: ['mongodb', 'database'] },
    });
    await db.providerRegion.create({
      data: { providerId: atlas.id, code: 'us-east', displayName: 'US East', providerRegionCode: 'US_EAST_1', isEnabled: true },
    });

    const supabase = await db.provider.create({
      data: { code: 'supabase', name: 'Supabase', kind: 'DATABASE', isEnabled: true, healthStatus: 'HEALTHY', supportedProducts: ['postgresql', 'backend'] },
    });
    await db.providerRegion.create({
      data: { providerId: supabase.id, code: 'us-east', displayName: 'US East', providerRegionCode: 'us-east-1', isEnabled: true },
    });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(db)
      .overrideProvider(AppConfigService)
      .useValue(configService)
      .compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.use(cookieParser());
    app.setGlobalPrefix('v1', { exclude: [{ path: 'health', method: RequestMethod.GET }] });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  async function registerAndLogin(email: string, name: string, orgName: string) {
    const reg = await request(app.getHttpServer())
      .post('/v1/auth/register')
      .send({ email, password: 'SecurePassword123', name, organizationName: orgName })
      .expect(201);
    const login = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ email, password: 'SecurePassword123' })
      .expect(200);
    return {
      userId: reg.body.data.user.id as string,
      orgId: reg.body.data.organization.id as string,
      token: login.body.data.accessToken as string,
      refreshToken: login.body.data.refreshToken as string,
    };
  }

  it('exposes public health, status, plans, and contact-sales endpoints', async () => {
    const health = await request(app.getHttpServer()).get('/health').expect(200);
    expect(health.body.status).toBe('ok');

    const status = await request(app.getHttpServer()).get('/v1/monitoring/status').expect(200);
    expect(status.body.data.overall).toBe('OPERATIONAL');
    expect(status.body.meta.requestId).toBeTruthy();

    const plans = await request(app.getHttpServer()).get('/v1/plans').expect(200);
    expect(plans.body.data[0].code).toBe('starter');
    expect(plans.body.data[0].monthlyPriceCents).toBe(2900);

    await request(app.getHttpServer())
      .post('/v1/contact-sales')
      .send({ name: 'Alex Morgan', email: 'alex@acme.example', company: 'Acme Corp', message: 'We need dedicated enterprise infrastructure.' })
      .expect(201);
  });

  it('handles full authentication lifecycle: register, login, refresh rotation, MFA enrollment and login', async () => {
    const alice = await registerAndLogin('alice@example.com', 'Alice', 'Alice Org');

    // Invalid password rejected
    await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ email: 'alice@example.com', password: 'WrongPassword999' })
      .expect(401);

    // Refresh token rotation
    const refreshed = await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken: alice.refreshToken })
      .expect(200);
    expect(refreshed.body.data.accessToken).toBeTruthy();
    // Old refresh token is now invalid
    await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken: alice.refreshToken })
      .expect(401);

    // MFA enrollment and enforcement
    const setup = await request(app.getHttpServer())
      .post('/v1/auth/mfa/setup')
      .set('Authorization', `Bearer ${alice.token}`)
      .expect(201);
    const code = generateMfaToken(setup.body.data.secret);
    const enabled = await request(app.getHttpServer())
      .post('/v1/auth/mfa/enable')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ token: code })
      .expect(201);
    expect(enabled.body.data.recoveryCodes).toHaveLength(8);

    // Login without MFA returns challenge
    const mfaReq = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ email: 'alice@example.com', password: 'SecurePassword123' })
      .expect(200);
    expect(mfaReq.body.data.mfaRequired).toBe(true);

    // Login with TOTP completes
    const mfaDone = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({
        email: 'alice@example.com',
        password: 'SecurePassword123',
        mfaChallenge: mfaReq.body.data.mfaChallenge,
        mfaToken: generateMfaToken(setup.body.data.secret),
      })
      .expect(200);
    expect(mfaDone.body.data.accessToken).toBeTruthy();
  });

  it('enforces admin RBAC and super-admin credential protection', async () => {
    const customer = await registerAndLogin('cust@example.com', 'Customer', 'Cust Org');
    const admin = await registerAndLogin('admin@example.com', 'Platform Admin', 'Admin Org');
    const superAdmin = await registerAndLogin('super@example.com', 'Super Admin', 'Super Org');

    await db.user.update({ where: { id: admin.userId }, data: { role: 'PLATFORM_ADMIN' } });
    await db.user.update({ where: { id: superAdmin.userId }, data: { role: 'SUPER_ADMIN' } });

    // Customer blocked from admin overview
    await request(app.getHttpServer()).get('/v1/admin/overview').set('Authorization', `Bearer ${customer.token}`).expect(403);

    // Platform admin allowed overview, but blocked from writing provider credentials
    await request(app.getHttpServer()).get('/v1/admin/overview').set('Authorization', `Bearer ${admin.token}`).expect(200);
    await request(app.getHttpServer())
      .put('/v1/admin/providers/mongodb-atlas/credentials')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ credentials: { clientId: 'cid', clientSecret: 'csec' } })
      .expect(403);

    // Super admin saves encrypted credentials (never exposed in GET metadata)
    await request(app.getHttpServer())
      .put('/v1/admin/providers/mongodb-atlas/credentials')
      .set('Authorization', `Bearer ${superAdmin.token}`)
      .send({ credentials: { clientId: 'cid-live', clientSecret: 'csec-live' } })
      .expect(200);

    const meta = await request(app.getHttpServer())
      .get('/v1/admin/providers/mongodb-atlas/credentials')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(meta.body.data.configured).toBe(true);
    expect(JSON.stringify(meta.body)).not.toContain('csec-live');

    // Account suspension requires mandatory reason
    await request(app.getHttpServer())
      .post(`/v1/admin/customers/${customer.userId}/suspend`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ reason: 'no' })
      .expect(400);
    await request(app.getHttpServer())
      .post(`/v1/admin/customers/${customer.userId}/suspend`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ reason: 'Verified terms of service violation' })
      .expect(201);
  });

  it('enforces provisioning workflow, idempotency, plan quotas, tenant isolation, credential rotation, backups, and API keys', async () => {
    const orgA = await registerAndLogin('orga@example.com', 'Owner A', 'Org Alpha');
    const orgB = await registerAndLogin('orgb@example.com', 'Owner B', 'Org Beta');

    // Provisioning without active subscription -> 402 PAYMENT_REQUIRED
    await request(app.getHttpServer())
      .post('/v1/databases')
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .send({ provider: 'mongodb-atlas', name: 'prod-alpha', region: 'us-east' })
      .expect(402);

    // Activate starter subscription for Org A (max 1 instance) via verified Stripe webhook!
    const stripe = new Stripe('sk_test_cloudbase_e2e');
    const checkoutPayload = JSON.stringify({
      id: 'evt_checkout_orgA',
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          customer: 'cus_orgA',
          subscription: 'sub_orgA',
          payment_status: 'paid',
          metadata: { organizationId: orgA.orgId, planCode: 'starter', interval: 'MONTHLY' },
        },
      },
    });
    const sig = stripe.webhooks.generateTestHeaderString({ payload: checkoutPayload, secret: STRIPE_WEBHOOK_SECRET });
    await request(app.getHttpServer())
      .post('/v1/billing/webhooks/stripe')
      .set('stripe-signature', sig)
      .set('Content-Type', 'application/json')
      .send(checkoutPayload)
      .expect(200);

    // Duplicate webhook event is safely idempotent
    const dup = await request(app.getHttpServer())
      .post('/v1/billing/webhooks/stripe')
      .set('stripe-signature', sig)
      .set('Content-Type', 'application/json')
      .send(checkoutPayload)
      .expect(200);
    expect(dup.body.data.duplicate).toBe(true);

    // Unconfigured provider (supabase has no credentials yet) -> 409 PROVIDER_UNCONFIGURED
    await request(app.getHttpServer())
      .post('/v1/databases')
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .send({ provider: 'supabase', name: 'pg-unconf', region: 'us-east' })
      .expect(409);

    // Successful provisioning request on configured MongoDB Atlas returns 202 QUEUED
    const created = await request(app.getHttpServer())
      .post('/v1/databases')
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .set('Idempotency-Key', 'idem-alpha-1')
      .send({ provider: 'mongodb-atlas', name: 'prod-alpha', region: 'us-east' })
      .expect(202);
    expect(created.body.data.instance.status).toBe('QUEUED');
    const instanceId = created.body.data.instance.id as string;

    // Duplicate request with same Idempotency-Key returns same job without double-provisioning
    const idemReplay = await request(app.getHttpServer())
      .post('/v1/databases')
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .set('Idempotency-Key', 'idem-alpha-1')
      .send({ provider: 'mongodb-atlas', name: 'prod-alpha', region: 'us-east' })
      .expect(202);
    expect(idemReplay.body.data.deduplicated).toBe(true);
    expect(idemReplay.body.data.job.id).toBe(created.body.data.job.id);

    // Second distinct database exceeds Starter quota (max 1) -> 402 PLAN_LIMIT_REACHED
    await request(app.getHttpServer())
      .post('/v1/databases')
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .send({ provider: 'mongodb-atlas', name: 'second-db', region: 'us-east' })
      .expect(402);

    // Strict tenant isolation: Org B CANNOT access Org A's database or org header
    await request(app.getHttpServer())
      .get(`/v1/databases/${instanceId}`)
      .set('Authorization', `Bearer ${orgB.token}`)
      .set('X-Organization-Id', orgB.orgId)
      .expect(404);
    await request(app.getHttpServer())
      .get('/v1/databases')
      .set('Authorization', `Bearer ${orgB.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .expect(403);

    // Credential rotation works & returns new password once
    const rotated = await request(app.getHttpServer())
      .post(`/v1/databases/${instanceId}/credentials/rotate`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .send({})
      .expect(201);
    expect(rotated.body.data.password).toBeTruthy();

    // Backup request starts as PENDING (never faked as COMPLETED)
    const backup = await request(app.getHttpServer())
      .post(`/v1/databases/${instanceId}/backups`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .send({ description: 'Pre-migration backup' })
      .expect(202);
    expect(backup.body.data.backup.status).toBe('PENDING');

    // API key generation returns secret ONCE, enforces permission scopes
    const apiKeyRes = await request(app.getHttpServer())
      .post('/v1/api-keys')
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .send({ name: 'CI Read Only', scopes: ['databases:read'] })
      .expect(201);
    const rawKey = apiKeyRes.body.data.secret as string;
    expect(rawKey.startsWith('cb_live_')).toBe(true);

    // API key allowed databases:read, denied databases:delete & admin
    await request(app.getHttpServer()).get('/v1/databases').set('X-API-Key', rawKey).expect(200);
    await request(app.getHttpServer())
      .delete(`/v1/databases/${instanceId}`)
      .set('X-API-Key', rawKey)
      .send({ confirmName: 'prod-alpha' })
      .expect(403);

    // Destructive delete requires confirmName match
    await request(app.getHttpServer())
      .delete(`/v1/databases/${instanceId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .send({ confirmName: 'wrong-name' })
      .expect(400);
    await request(app.getHttpServer())
      .delete(`/v1/databases/${instanceId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .send({ confirmName: 'prod-alpha' })
      .expect(202);

    // Payment failure webhook transitions subscription to PAST_DUE
    const failPayload = JSON.stringify({
      id: 'evt_fail_1',
      object: 'event',
      type: 'invoice.payment_failed',
      data: {
        object: {
          id: 'in_fail_1',
          customer: 'cus_orgA',
          subscription: 'sub_orgA',
          amount_due: 2900,
          amount_paid: 0,
          currency: 'usd',
          attempt_count: 1,
        },
      },
    });
    const failSig = stripe.webhooks.generateTestHeaderString({ payload: failPayload, secret: STRIPE_WEBHOOK_SECRET });
    await request(app.getHttpServer())
      .post('/v1/billing/webhooks/stripe')
      .set('stripe-signature', failSig)
      .set('Content-Type', 'application/json')
      .send(failPayload)
      .expect(200);

    const subState = await request(app.getHttpServer())
      .get('/v1/billing/subscription')
      .set('Authorization', `Bearer ${orgA.token}`)
      .set('X-Organization-Id', orgA.orgId)
      .expect(200);
    expect(subState.body.data.subscription.status).toBe('PAST_DUE');

    // Organization creation & team invitation flow
    const newOrg = await request(app.getHttpServer())
      .post('/v1/organizations')
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: 'Platform Engineering' })
      .expect(201);
    const inv = await request(app.getHttpServer())
      .post(`/v1/organizations/${newOrg.body.data.id}/invitations`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: 'orgb@example.com', role: 'DEVELOPER' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/v1/invitations/accept')
      .set('Authorization', `Bearer ${orgB.token}`)
      .send({ token: inv.body.data.devInviteToken })
      .expect(201);
  });

  it('serves trained AI assistant answers and allows admins to train custom knowledge live', async () => {
    // Public user asks about MongoDB Atlas & pricing
    const q1 = await request(app.getHttpServer())
      .post('/v1/assistant/chat')
      .send({ message: 'How does Cloudbase integrate with MongoDB Atlas?' })
      .expect(200);
    expect(q1.body.data.reply).toContain('MongoDB Atlas');
    expect(q1.body.data.sources.length).toBeGreaterThan(0);

    // Admin trains a new custom knowledge entry
    const trainer = await registerAndLogin('trainer@example.com', 'Trainer Admin', 'Trainer Org');
    await db.user.update({ where: { id: trainer.userId }, data: { role: 'PLATFORM_ADMIN' } });

    const trained = await request(app.getHttpServer())
      .post('/v1/admin/assistant/train')
      .set('Authorization', `Bearer ${trainer.token}`)
      .send({
        title: 'Dedicated Enterprise Maintenance Window',
        category: 'Operations',
        keywords: ['maintenance window', 'enterprise schedule', 'utc sunday'],
        answer: 'Enterprise dedicated maintenance windows run Sundays between 02:00 and 04:00 UTC with zero-downtime failover.',
      })
      .expect(201);
    expect(trained.body.data.id).toBeTruthy();

    // Immediately verify trained knowledge is retrieved
    const q2 = await request(app.getHttpServer())
      .post('/v1/assistant/chat')
      .send({ message: 'When is the enterprise maintenance window?' })
      .expect(200);
    expect(q2.body.data.reply).toContain('02:00 and 04:00 UTC');
  });

  it('tracks real-time client locations via heartbeat and restricts /admin/locations to admins', async () => {
    const client = await registerAndLogin('geo-client@example.com', 'Geo Client', 'Geo Org');
    const admin = await registerAndLogin('geo-admin@example.com', 'Geo Admin', 'Geo Ops');
    await db.user.update({ where: { id: admin.userId }, data: { role: 'PLATFORM_ADMIN' } });

    // Customer sends real-time browser GPS heartbeat
    const hb = await request(app.getHttpServer())
      .post('/v1/presence/heartbeat')
      .set('Authorization', `Bearer ${client.token}`)
      .send({
        path: '/dashboard/databases',
        timezone: 'America/New_York',
        latitude: 40.7128,
        longitude: -74.006,
        accuracyMeters: 25,
      })
      .expect(200);
    expect(hb.body.data.presenceStatus).toBe('ONLINE');
    expect(hb.body.data.location.locationSource).toBe('BROWSER_GPS');

    // Regular customer cannot access admin live location feed -> 403
    await request(app.getHttpServer())
      .get('/v1/admin/locations')
      .set('Authorization', `Bearer ${client.token}`)
      .expect(403);

    // Admin retrieves live real-time location snapshot
    const snap = await request(app.getHttpServer())
      .get('/v1/admin/locations')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);
    const tracked = snap.body.data.clients.find((c: any) => c.email === 'geo-client@example.com');
    expect(tracked).toBeDefined();
    expect(tracked.presenceStatus).toBe('ONLINE');
    expect(tracked.currentPath).toBe('/dashboard/databases');
    expect(tracked.latitude).toBeCloseTo(40.7128, 3);
    expect(tracked.longitude).toBeCloseTo(-74.006, 3);
    expect(tracked.timezone).toBe('America/New_York');
  });

  it('verifies Flutterwave verif-hash webhooks, activates USD subscriptions and prevents duplicates', async () => {
    const flwCustomer = await registerAndLogin('flw-owner@example.com', 'Flutterwave Owner', 'FLW Org');

    const payload = {
      event: 'charge.completed',
      data: {
        id: 778899,
        tx_ref: `cb_${flwCustomer.orgId}__starter__MONTHLY__e2e1`,
        flw_ref: 'FLW-E2E-778899',
        amount: 29,
        currency: 'USD',
        status: 'successful',
        customer: { email: 'flw-owner@example.com', name: 'Flutterwave Owner' },
      },
    };

    // Forged or missing verif-hash -> 400 INVALID_SIGNATURE
    await request(app.getHttpServer())
      .post('/v1/billing/webhooks/flutterwave')
      .set('verif-hash', 'forged_hash')
      .send(payload)
      .expect(400);

    // Valid verif-hash -> activates Starter USD subscription & creates PAID invoice
    const ok = await request(app.getHttpServer())
      .post('/v1/billing/webhooks/flutterwave')
      .set('verif-hash', FLUTTERWAVE_WEBHOOK_HASH)
      .send(payload)
      .expect(200);
    expect(ok.body.data.received).toBe(true);
    expect(ok.body.data.duplicate).toBe(false);

    // Duplicate webhook replay -> safely deduplicated
    const dup = await request(app.getHttpServer())
      .post('/v1/billing/webhooks/flutterwave')
      .set('verif-hash', FLUTTERWAVE_WEBHOOK_HASH)
      .send(payload)
      .expect(200);
    expect(dup.body.data.duplicate).toBe(true);

    // Active USD subscription & invoice visible in Billing API
    const subRes = await request(app.getHttpServer())
      .get('/v1/billing/subscription')
      .set('Authorization', `Bearer ${flwCustomer.token}`)
      .set('X-Organization-Id', flwCustomer.orgId)
      .expect(200);
    expect(subRes.body.data.paymentProvider).toBe('paypal');
    expect(subRes.body.data.subscription.status).toBe('ACTIVE');
    expect(subRes.body.data.subscription.plan.code).toBe('starter');

    const invRes = await request(app.getHttpServer())
      .get('/v1/billing/invoices')
      .set('Authorization', `Bearer ${flwCustomer.token}`)
      .set('X-Organization-Id', flwCustomer.orgId)
      .expect(200);
    expect(invRes.body.data.length).toBeGreaterThanOrEqual(1);
    expect(invRes.body.data[0].amountPaidCents).toBe(2900);
    expect(invRes.body.data[0].currency).toBe('USD');
  });

  it('rejects unsigned PayPal webhooks and applies verified PayPal USD sales idempotently', async () => {
    const ppCustomer = await registerAndLogin('pp-owner@example.com', 'PayPal Owner', 'PP Org');

    const salePayload = {
      id: 'WH-PP-E2E-1',
      event_type: 'PAYMENT.SALE.COMPLETED',
      resource: {
        id: 'SALE-E2E-1',
        billing_agreement_id: 'I-SUB-E2E-1',
        custom: `cb_${ppCustomer.orgId}__starter__MONTHLY__pp1`,
        amount: { total: '29.00', currency: 'USD' },
      },
    };

    // Missing PayPal signature headers -> 400 INVALID_SIGNATURE
    await request(app.getHttpServer())
      .post('/v1/billing/webhooks/paypal')
      .send(salePayload)
      .expect(400);

    // Verified PayPal webhook activates Starter USD subscription & creates PAID invoice
    const verifySpy = jest.spyOn(configService.paypal, 'verifyWebhookSignature').mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    const ok = await request(app.getHttpServer())
      .post('/v1/billing/webhooks/paypal')
      .set('paypal-auth-algo', 'SHA256withRSA')
      .set('paypal-cert-url', 'https://api.sandbox.paypal.com/cert')
      .set('paypal-transmission-id', 'tx-1')
      .set('paypal-transmission-sig', 'valid-sig')
      .set('paypal-transmission-time', '2026-12-22T12:00:00Z')
      .send(salePayload)
      .expect(200);
    expect(ok.body.data.received).toBe(true);
    expect(ok.body.data.duplicate).toBe(false);

    // Replay -> safely deduplicated
    const dup = await request(app.getHttpServer())
      .post('/v1/billing/webhooks/paypal')
      .set('paypal-auth-algo', 'SHA256withRSA')
      .set('paypal-cert-url', 'https://api.sandbox.paypal.com/cert')
      .set('paypal-transmission-id', 'tx-1')
      .set('paypal-transmission-sig', 'valid-sig')
      .set('paypal-transmission-time', '2026-12-22T12:00:00Z')
      .send(salePayload)
      .expect(200);
    expect(dup.body.data.duplicate).toBe(true);
    verifySpy.mockRestore();

    const subRes = await request(app.getHttpServer())
      .get('/v1/billing/subscription')
      .set('Authorization', `Bearer ${ppCustomer.token}`)
      .set('X-Organization-Id', ppCustomer.orgId)
      .expect(200);
    expect(subRes.body.data.paymentProvider).toBe('paypal');
    expect(subRes.body.data.subscription.status).toBe('ACTIVE');
    expect(subRes.body.data.subscription.paymentProvider).toBe('PAYPAL');

    // Verify invoice list, real vector PDF binary generation, email endpoint, and cross-tenant isolation
    const invList = await request(app.getHttpServer())
      .get('/v1/billing/invoices')
      .set('Authorization', `Bearer ${ppCustomer.token}`)
      .set('X-Organization-Id', ppCustomer.orgId)
      .expect(200);
    expect(invList.body.data.length).toBeGreaterThanOrEqual(1);
    const invoiceId = invList.body.data[0].id as string;

    const pdfRes = await request(app.getHttpServer())
      .get(`/v1/billing/invoices/${invoiceId}/pdf`)
      .set('Authorization', `Bearer ${ppCustomer.token}`)
      .set('X-Organization-Id', ppCustomer.orgId)
      .buffer(true)
      .expect(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.isBuffer(pdfRes.body) ? pdfRes.body.subarray(0, 5).toString('utf8') : String(pdfRes.text).slice(0, 5)).toBe('%PDF-');

    const mailRes = await request(app.getHttpServer())
      .post(`/v1/billing/invoices/${invoiceId}/email`)
      .set('Authorization', `Bearer ${ppCustomer.token}`)
      .set('X-Organization-Id', ppCustomer.orgId)
      .send({ email: 'finance@pporg.example' })
      .expect(200);
    expect(mailRes.body.data.recipient).toBe('finance@pporg.example');
    expect(mailRes.body.data.filename).toMatch(/^CloudBase-Invoice-.*\.pdf$/);

    // Cross-tenant PDF isolation: another org cannot fetch this invoice PDF
    const otherUser = await registerAndLogin('intruder@example.com', 'Other User', 'Other Org');
    await request(app.getHttpServer())
      .get(`/v1/billing/invoices/${invoiceId}/pdf`)
      .set('Authorization', `Bearer ${otherUser.token}`)
      .set('X-Organization-Id', otherUser.orgId)
      .expect(404);
  });
});
