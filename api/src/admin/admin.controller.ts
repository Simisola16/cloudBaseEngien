import { Body, Controller, Delete, Get, HttpStatus, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { annualPriceCents, buildPaginationMeta, normalizePagination, planInputSchema, UserRole } from '@cloudbase/shared';
import { generateOpaqueToken, signAccessToken } from '@cloudbase/auth';
import { billingIntervalDurationMs, estimateMargin, ledgerKey, priceForInterval, type PayPalBillingInterval } from '@cloudbase/billing';
import { sanitizePlainText } from '@cloudbase/security';
import {
  CurrentAuth,
  RequirePermissions,
  RequireRoles,
  type AuthContext,
  type AuthedRequest,
} from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { ProviderRuntimeService } from '../common/provider-runtime.service';
import { QueueService } from '../common/queue.service';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../common/errors';
import { paginated } from '../common/envelope';
import { computePresenceStatus } from '../presence/presence.service';
import { BillingService } from '../billing/billing.service';
import { EmailService } from '../notifications/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ProvisioningService } from '../provisioning/provisioning.service';
import { VpsService } from '../vps/vps.service';

@ApiTags('Admin')
@ApiBearerAuth()
@RequireRoles(UserRole.SUPPORT_AGENT, UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly runtime: ProviderRuntimeService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly billingService: BillingService,
    private readonly emailService: EmailService,
    private readonly notifications: NotificationsService,
    private readonly provisioning: ProvisioningService,
    private readonly vpsService: VpsService,
  ) {}

  // ────────────────────────── Overview ──────────────────────────

  @Get('overview')
  @RequirePermissions('admin:read')
  async overview() {
    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const [
      totalCustomers,
      newRegistrations30d,
      activeSubscriptions,
      activeDeployments,
      provisioningFailures24h,
      vpsInstances,
      activePublicVpsPlans,
      redisHealth,
      paidInvoices,
      providerCosts,
      recentActivity,
    ] = await Promise.all([
      this.prisma.user.count({ where: { deletedAt: null } }),
      this.prisma.user.count({ where: { deletedAt: null, createdAt: { gte: since30d } } }),
      this.prisma.subscription.findMany({ where: { status: { in: ['ACTIVE', 'TRIALING'] } }, include: { plan: true } }),
      this.prisma.databaseInstance.count({ where: { status: 'ACTIVE', deletedAt: null } }),
      this.prisma.deploymentJob.count({ where: { status: 'FAILED', createdAt: { gte: since24h } } }),
      this.prisma.vpsInstance.findMany({
        select: {
          status: true,
          priceCents: true,
          estimatedCostCents: true,
          updatedAt: true,
        },
      }),
      this.prisma.vpsPlan.count({ where: { isActive: true, isPublic: true } }),
      this.queue.checkHealth().catch(() => ({ status: 'error', detail: 'Unable to check Redis' })),
      this.prisma.invoice.findMany({ where: { status: 'PAID' }, orderBy: { paidAt: 'asc' }, take: 500 }),
      this.prisma.providerCost.findMany({ orderBy: { periodStart: 'asc' }, take: 500 }),
      this.prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 15 }),
    ]);

    const subscriptionMrrCents = activeSubscriptions.reduce((acc, sub) => {
      const price = priceForInterval(
        {
          monthlyPriceCents: sub.plan.monthlyPriceCents,
          annualDiscountPercent: Number(sub.plan.annualDiscountPercent),
          isCustomPricing: sub.plan.isCustomPricing,
        },
        sub.interval as 'MONTHLY' | 'ANNUAL',
        sub.customPriceCents,
      );
      return acc + (price.effectiveMonthlyCents ?? 0);
    }, 0);

    const vpsCounts = {
      active: 0,
      provisioning: 0,
      stopped: 0,
      suspended: 0,
      failed: 0,
      pendingPayment: 0,
      total: 0,
    };
    let vpsMonthlyRecurringCents = 0;
    let vpsEstimatedMonthlyCostCents = 0;
    let vpsProvisioningFailures24h = 0;

    for (const inst of vpsInstances) {
      if (inst.status === 'CANCELED') continue;
      vpsCounts.total += 1;
      if (inst.status === 'ACTIVE') vpsCounts.active += 1;
      else if (inst.status === 'PROVISIONING' || inst.status === 'REINSTALLING') vpsCounts.provisioning += 1;
      else if (inst.status === 'STOPPED') vpsCounts.stopped += 1;
      else if (inst.status === 'SUSPENDED') vpsCounts.suspended += 1;
      else if (inst.status === 'FAILED') {
        vpsCounts.failed += 1;
        if (inst.updatedAt >= since24h) vpsProvisioningFailures24h += 1;
      } else if (inst.status === 'PENDING_PAYMENT') vpsCounts.pendingPayment += 1;

      if (
        inst.status === 'ACTIVE' ||
        inst.status === 'STOPPED' ||
        inst.status === 'PROVISIONING' ||
        inst.status === 'REINSTALLING'
      ) {
        vpsMonthlyRecurringCents += inst.priceCents;
        vpsEstimatedMonthlyCostCents += inst.estimatedCostCents;
      }
    }

    const mrrCents = subscriptionMrrCents + vpsMonthlyRecurringCents;
    const vpsMarginCents = vpsMonthlyRecurringCents - vpsEstimatedMonthlyCostCents;

    // Live Contabo VPS API health check (cached OAuth token, safe fallback on error)
    let contaboStatus: 'HEALTHY' | 'UNCONFIGURED' | 'ERROR' = 'UNCONFIGURED';
    let contaboDetail = 'Contabo API credentials are not configured in server environment.';
    let contaboError: string | null = null;
    if (this.appConfig.contabo.isConfigured) {
      try {
        const info = await this.appConfig.contabo.testConnection();
        contaboStatus = 'HEALTHY';
        contaboDetail = `${info.accountName} · ${info.totalInstances} upstream node${info.totalInstances === 1 ? '' : 's'} · ${activePublicVpsPlans} active plan${activePublicVpsPlans === 1 ? '' : 's'}`;
      } catch (err) {
        contaboStatus = 'ERROR';
        contaboError = (err as Error).message || 'Contabo API authentication or connectivity failed.';
        contaboDetail = 'Upstream VPS API returned an error during live check.';
      }
    }

    const flags = this.appConfig.config.flags;
    const vpsInfrastructureHealth = [
      {
        code: 'contabo-vps',
        name: 'Contabo Cloud VPS API',
        category: 'VPS Provisioning',
        status: contaboStatus,
        availability: contaboStatus === 'HEALTHY' ? 'ACTIVE' : contaboStatus === 'ERROR' ? 'DEGRADED' : 'AWAITING_CREDENTIALS',
        detail: contaboDetail,
        error: contaboError,
      },
      {
        code: 'vps-catalog',
        name: 'VPS Server Plans & Catalog',
        category: 'Catalog',
        status: activePublicVpsPlans > 0 ? 'HEALTHY' : 'UNCONFIGURED',
        availability: activePublicVpsPlans > 0 ? 'ACTIVE' : 'AWAITING_CREDENTIALS',
        detail: `${activePublicVpsPlans} public tiers · ${vpsCounts.active} running / ${vpsCounts.total} total client VPS`,
        error: null,
      },
      {
        code: 'paypal-billing',
        name: `PayPal Billing Gateway (${flags.paypalMode.toUpperCase()})`,
        category: 'Payments',
        status: flags.isPayPalConfigured ? 'HEALTHY' : 'UNCONFIGURED',
        availability: flags.isPayPalConfigured ? 'ACTIVE' : 'AWAITING_CREDENTIALS',
        detail: flags.isPayPalWebhookConfigured
          ? 'USD card checkout, vaulting & live webhooks configured'
          : flags.isPayPalConfigured
            ? 'Card checkout configured (webhook ID not set)'
            : 'PayPal credentials not configured',
        error: null,
      },
      {
        code: 'resend-email',
        name: 'Transactional Email Delivery',
        category: 'Notifications',
        status: flags.isEmailConfigured ? 'HEALTHY' : 'UNCONFIGURED',
        availability: flags.isEmailConfigured ? 'ACTIVE' : 'AWAITING_CREDENTIALS',
        detail: flags.isEmailConfigured
          ? 'Verification, team invites, VPS credentials, invoices & admin alerts'
          : 'Email provider credentials not configured',
        error: null,
      },
      {
        code: 'redis-queue',
        name: 'Redis & Background Workers',
        category: 'Control Plane',
        status:
          redisHealth.status === 'up'
            ? 'HEALTHY'
            : redisHealth.status === 'unconfigured'
              ? 'UNCONFIGURED'
              : 'ERROR',
        availability: redisHealth.status === 'up' ? 'ACTIVE' : 'DEGRADED',
        detail:
          redisHealth.status === 'up'
            ? 'Async VPS provisioning, billing sync & reconciliation active'
            : 'Redis queue unavailable or unconfigured',
        error: null,
      },
    ];

    const revByMonth = new Map<string, number>();
    for (const inv of paidInvoices) {
      const m = (inv.paidAt ?? inv.createdAt).toISOString().slice(0, 7);
      revByMonth.set(m, (revByMonth.get(m) ?? 0) + inv.amountPaidCents);
    }
    const costByMonth = new Map<string, number>();
    for (const c of providerCosts) {
      const m = c.periodStart.toISOString().slice(0, 7);
      costByMonth.set(m, (costByMonth.get(m) ?? 0) + c.amountCents);
    }

    return {
      totalCustomers,
      activeSubscriptions: activeSubscriptions.length,
      mrrCents,
      subscriptionMrrCents,
      newRegistrations30d,
      activeDeployments,
      provisioningFailures24h,
      vpsSummary: {
        ...vpsCounts,
        activePublicPlans: activePublicVpsPlans,
        monthlyRecurringCents: vpsMonthlyRecurringCents,
        estimatedMonthlyCostCents: vpsEstimatedMonthlyCostCents,
        marginCents: vpsMarginCents,
        provisioningFailures24h: vpsProvisioningFailures24h,
      },
      vpsInfrastructureHealth,
      providerHealth: vpsInfrastructureHealth.map((item) => ({
        code: item.code,
        name: item.name,
        isEnabled: item.status !== 'UNCONFIGURED',
        healthStatus: item.status,
        availability: item.availability,
        lastHealthCheckAt: new Date().toISOString(),
      })),
      revenueSeries: [...revByMonth.entries()].map(([month, revenueCents]) => ({ month, revenueCents })),
      costSeries: [...costByMonth.entries()].map(([month, providerCostCents]) => ({ month, providerCostCents })),
      recentActivity,
    };
  }

  // ────────────────────────── Customers ──────────────────────────

  @Get('customers')
  @RequirePermissions('admin:read')
  async listCustomers(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where: Record<string, unknown> = {
      deletedAt: null,
      ...(status ? { status } : {}),
      ...(search
        ? {
            OR: [
              { email: { contains: search, mode: 'insensitive' } },
              { name: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({
        where: where as never,
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          status: true,
          mfaEnabled: true,
          emailVerifiedAt: true,
          suspendedReason: true,
          lastLoginAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.take,
      }),
      this.prisma.user.count({ where: where as never }),
    ]);

    const userIds = rows.map((r) => r.id);
    const sessions = userIds.length
      ? await this.prisma.session.findMany({
          where: { userId: { in: userIds } },
          orderBy: { lastUsedAt: 'desc' },
        })
      : [];
    const latestSessionByUser = new Map<string, (typeof sessions)[number]>();
    const toMs = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : 0);
    for (const s of sessions) {
      const prev = latestSessionByUser.get(s.userId);
      const sTime = toMs(s.lastHeartbeatAt ?? s.lastUsedAt ?? s.createdAt);
      const prevTime = prev ? toMs(prev.lastHeartbeatAt ?? prev.lastUsedAt ?? prev.createdAt) : -1;
      if (!prev || sTime > prevTime) {
        latestSessionByUser.set(s.userId, s);
      }
    }

    const nowMs = Date.now();
    const enriched = rows.map((row) => {
      const s = latestSessionByUser.get(row.id);
      return {
        ...row,
        location: s
          ? {
              presenceStatus: computePresenceStatus(s.lastHeartbeatAt, s.revokedAt, nowMs),
              ipAddress: s.ipAddress ?? null,
              city: s.city ?? null,
              region: s.region ?? null,
              country: s.country ?? null,
              countryCode: s.countryCode ?? null,
              latitude: s.latitude ?? null,
              longitude: s.longitude ?? null,
              timezone: s.timezone ?? null,
              locationSource: s.locationSource ?? null,
              currentPath: s.currentPath ?? null,
              lastHeartbeatAt: s.lastHeartbeatAt ? s.lastHeartbeatAt.toISOString() : null,
            }
          : {
              presenceStatus: 'OFFLINE',
              ipAddress: null,
              city: null,
              region: null,
              country: null,
              countryCode: null,
              latitude: null,
              longitude: null,
              timezone: null,
              locationSource: null,
              currentPath: null,
              lastHeartbeatAt: null,
            },
      };
    });

    return paginated(enriched, buildPaginationMeta(p.page, p.pageSize, total));
  }

  @Get('customers/:id')
  @RequirePermissions('admin:read')
  async getCustomer(@Param('id') id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        status: true,
        mfaEnabled: true,
        emailVerifiedAt: true,
        suspendedAt: true,
        suspendedReason: true,
        lastLoginAt: true,
        createdAt: true,
        memberships: { include: { organization: { include: { subscriptions: { include: { plan: true } } } } } },
        ticketsCreated: { orderBy: { createdAt: 'desc' }, take: 20 },
      },
    });
    if (!user) throw new AppError('NOT_FOUND', 'Customer not found.', HttpStatus.NOT_FOUND);
    const orgIds = user.memberships.map((m) => m.organizationId);
    const [deployments, invoices] = await Promise.all([
      this.prisma.databaseInstance.findMany({
        where: { organizationId: { in: orgIds }, deletedAt: null },
        select: { id: true, name: true, engine: true, region: true, status: true, createdAt: true, provider: { select: { code: true, name: true } } },
      }),
      this.prisma.invoice.findMany({ where: { organizationId: { in: orgIds } }, orderBy: { createdAt: 'desc' }, take: 20 }),
    ]);
    return { user, deployments, invoices };
  }

  @Post('customers/:id/send-password-reset')
  @RequireRoles(UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:write')
  async sendCustomerPasswordReset(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Req() req: AuthedRequest,
  ) {
    const target = await this.prisma.user.findUnique({ where: { id } });
    if (!target || target.deletedAt) {
      throw new AppError('NOT_FOUND', 'Client account not found.', HttpStatus.NOT_FOUND);
    }
    if (target.email.toLowerCase().endsWith('.internal')) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Internal system accounts cannot receive external reset emails.',
        HttpStatus.BAD_REQUEST,
      );
    }

    await this.prisma.verificationToken.updateMany({
      where: { userId: target.id, type: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: new Date() },
    });

    const reset = generateOpaqueToken(32);
    await this.prisma.verificationToken.create({
      data: {
        userId: target.id,
        type: 'PASSWORD_RESET',
        tokenHash: reset.hash,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    const delivery = await this.emailService.sendPasswordResetEmail({
      to: target.email,
      name: target.name,
      resetToken: reset.token,
    });

    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.customer.password_reset_sent',
      resourceType: 'User',
      resourceId: target.id,
      metadata: { targetEmail: target.email, sent: delivery.sent, provider: delivery.provider },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    if (!delivery.sent) {
      throw new AppError(
        'EMAIL_DELIVERY_FAILED',
        delivery.message || 'Unable to deliver password reset email right now.',
        HttpStatus.BAD_GATEWAY,
      );
    }

    return { sent: true, email: target.email, messageId: delivery.messageId ?? null };
  }

  @Post('customers/:id/impersonate')
  @RequireRoles(UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:write')
  async impersonateCustomer(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Req() req: AuthedRequest,
  ) {
    if (!auth.sessionId) {
      throw new AppError('UNAUTHENTICATED', 'An active admin session is required to log in as a client.', HttpStatus.UNAUTHORIZED);
    }
    if (id === auth.userId) {
      throw new AppError('VALIDATION_FAILED', 'You are already signed into this account.', HttpStatus.BAD_REQUEST);
    }

    const target = await this.prisma.user.findUnique({
      where: { id },
      include: {
        memberships: {
          where: { organization: { deletedAt: null } },
          orderBy: { createdAt: 'asc' },
          take: 1,
          include: { organization: { select: { id: true, name: true } } },
        },
      },
    });

    if (!target || target.deletedAt) {
      throw new AppError('NOT_FOUND', 'Client account not found.', HttpStatus.NOT_FOUND);
    }
    if (target.role === 'SUPER_ADMIN') {
      throw new AppError('FORBIDDEN', 'Super administrator accounts cannot be impersonated.', HttpStatus.FORBIDDEN);
    }
    if (auth.platformRole !== 'SUPER_ADMIN' && target.role === 'PLATFORM_ADMIN') {
      throw new AppError('FORBIDDEN', 'Only a super administrator can log in as another platform administrator.', HttpStatus.FORBIDDEN);
    }
    if (target.status === 'SUSPENDED') {
      throw new AppError(
        'ACCOUNT_SUSPENDED',
        'This account is currently suspended. Reactivate it before logging in as client.',
        HttpStatus.CONFLICT,
      );
    }

    const ttlSeconds = 60 * 60; // 60-minute audited impersonation session
    const accessToken = signAccessToken(
      {
        sub: target.id,
        sid: auth.sessionId,
        role: target.role,
        impBy: auth.userId,
      },
      this.appConfig.config.authSecret,
      ttlSeconds,
    );

    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.customer.impersonated',
      resourceType: 'User',
      resourceId: target.id,
      metadata: {
        adminEmail: auth.email,
        targetEmail: target.email,
        targetName: target.name,
        targetRole: target.role,
        ttlSeconds,
      },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    const primaryOrg = target.memberships[0]?.organization ?? null;

    return {
      accessToken,
      expiresInSeconds: ttlSeconds,
      organizationId: primaryOrg?.id ?? null,
      organizationName: primaryOrg?.name ?? null,
      user: {
        id: target.id,
        email: target.email,
        name: target.name,
        role: target.role,
        mfaEnabled: target.mfaEnabled,
        emailVerified: Boolean(target.emailVerifiedAt),
        createdAt: target.createdAt.toISOString(),
      },
      impersonatedBy: {
        id: auth.userId,
        email: auth.email,
        name: auth.name,
      },
    };
  }

  @Post('customers/:id/suspend')
  @RequirePermissions('admin:write')
  async suspendCustomer(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { reason?: string },
    @Req() req: AuthedRequest,
  ) {
    const reason = sanitizePlainText(body?.reason ?? '', 500);
    if (reason.length < 5) {
      throw new AppError('VALIDATION_FAILED', 'A mandatory audit reason (min 5 characters) is required to suspend an account.', HttpStatus.BAD_REQUEST);
    }
    const target = await this.prisma.user.findUnique({ where: { id } });
    if (!target) throw new AppError('NOT_FOUND', 'Customer not found.', HttpStatus.NOT_FOUND);
    if (target.role === 'SUPER_ADMIN' && auth.platformRole !== 'SUPER_ADMIN') {
      throw new AppError('FORBIDDEN', 'Only a super administrator can suspend another super administrator.', HttpStatus.FORBIDDEN);
    }
    await this.prisma.user.update({
      where: { id },
      data: { status: 'SUSPENDED', suspendedAt: new Date(), suspendedReason: reason, suspendedById: auth.userId },
    });
    await this.prisma.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.customer.suspended',
      resourceType: 'User',
      resourceId: id,
      reason,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    void this.emailService
      .sendAccountStatusEmail({ to: target.email, name: target.name, suspended: true, reason })
      .catch(() => {});
    return { suspended: true };
  }

  @Post('customers/:id/reactivate')
  @RequirePermissions('admin:write')
  async reactivateCustomer(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { reason?: string },
    @Req() req: AuthedRequest,
  ) {
    const reason = sanitizePlainText(body?.reason ?? 'Account reactivated by administrator', 500);
    const updatedUser = await this.prisma.user.update({
      where: { id },
      data: { status: 'ACTIVE', suspendedAt: null, suspendedReason: null, suspendedById: null },
    });
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.customer.reactivated',
      resourceType: 'User',
      resourceId: id,
      reason,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    void this.emailService
      .sendAccountStatusEmail({ to: updatedUser.email, name: updatedUser.name, suspended: false })
      .catch(() => {});
    return { reactivated: true };
  }

  @Patch('customers/:id/role')
  @RequireRoles(UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:super')
  async updateCustomerRole(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { role: UserRole },
    @Req() req: AuthedRequest,
  ) {
    const updated = await this.prisma.user.update({ where: { id }, data: { role: body.role } });
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.customer.role_changed',
      resourceType: 'User',
      resourceId: id,
      metadata: { newRole: body.role },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { id: updated.id, role: updated.role };
  }

  // ────────────────────────── Organizations & Deployments ──────────────────────────

  @Get('organizations')
  @RequirePermissions('admin:read')
  async listOrganizations(@Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const [rows, total] = await Promise.all([
      this.prisma.organization.findMany({
        where: { deletedAt: null },
        include: {
          owner: { select: { name: true, email: true } },
          _count: { select: { members: true, databaseInstances: true, storageBuckets: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.take,
      }),
      this.prisma.organization.count({ where: { deletedAt: null } }),
    ]);
    return paginated(rows, buildPaginationMeta(p.page, p.pageSize, total));
  }

  @Get('deployments')
  @RequirePermissions('admin:read')
  async listDeployments(@Query('status') status?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where = { deletedAt: null, ...(status ? { status: status as never } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.databaseInstance.findMany({
        where,
        include: {
          organization: { select: { id: true, name: true, slug: true } },
          provider: { select: { code: true, name: true } },
          plan: { select: { code: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.take,
      }),
      this.prisma.databaseInstance.count({ where }),
    ]);
    return paginated(rows, buildPaginationMeta(p.page, p.pageSize, total));
  }

  @Get('jobs')
  @RequirePermissions('admin:read')
  async listJobs(@Query('status') status?: string) {
    return this.prisma.deploymentJob.findMany({
      where: status ? { status: status as never } : {},
      include: {
        organization: { select: { name: true } },
        instance: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  @Post('jobs/:id/retry')
  @RequirePermissions('admin:write')
  async retryJob(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Req() req: AuthedRequest) {
    const job = await this.prisma.deploymentJob.findUnique({ where: { id } });
    if (!job) throw new AppError('NOT_FOUND', 'Job not found.', HttpStatus.NOT_FOUND);
    await this.prisma.deploymentJob.update({
      where: { id },
      data: { status: 'QUEUED', errorCode: null, errorMessage: null },
    });
    await this.queue.enqueueProvisioning({
      jobId: job.id,
      organizationId: job.organizationId,
      instanceId: job.instanceId ?? undefined,
      type: job.type,
    });
    this.provisioning.triggerInlineIfEnabled(job.id);
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.job.retried',
      resourceType: 'DeploymentJob',
      resourceId: job.id,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { retried: true };
  }

  // ────────────────────────── Providers & Credentials ──────────────────────────

  @Get('providers')
  @RequirePermissions('admin:read')
  async listProviders() {
    const providers = await this.prisma.provider.findMany({
      include: { regions: true, capabilities: true, _count: { select: { databaseInstances: true, storageBuckets: true } } },
      orderBy: { name: 'asc' },
    });
    const enriched = await Promise.all(
      providers.map(async (p) => {
        const creds = await this.runtime.resolveCredentials(p.id, p.code);
        const def = this.runtime.registry.has(p.code) ? this.runtime.registry.getDefinition(p.code) : null;
        return {
          ...p,
          availability: await this.runtime.computeAvailability(p),
          credentialSource: creds.source,
          missingCredentialFields: def ? this.runtime.registry.missingCredentialFields(p.code, creds.payload) : [],
          requiredCredentialFields: def?.requiredCredentialFields ?? [],
          optionalCredentialFields: def?.optionalCredentialFields ?? [],
        };
      }),
    );
    return enriched.sort((a, b) => {
      if (a.code === 'orbit-cloud') return -1;
      if (b.code === 'orbit-cloud') return 1;
      return a.name.localeCompare(b.name);
    });
  }

  @Post('providers')
  @RequirePermissions('admin:providers')
  async registerProvider(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { code: string; name: string; kind: 'DATABASE' | 'OBJECT_STORAGE'; supportedProducts?: string[]; capacityLimit?: number | null },
    @Req() req: AuthedRequest,
  ) {
    const created = await this.prisma.provider.create({
      data: {
        code: body.code.toLowerCase().trim(),
        name: body.name.trim(),
        kind: body.kind,
        isEnabled: false,
        healthStatus: 'UNCONFIGURED',
        supportedProducts: body.supportedProducts ?? [],
        capacityLimit: body.capacityLimit ?? null,
      },
    });
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.provider.registered',
      resourceType: 'Provider',
      resourceId: created.code,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return created;
  }

  @Patch('providers/:code')
  @RequirePermissions('admin:providers')
  async updateProvider(
    @CurrentAuth() auth: AuthContext,
    @Param('code') code: string,
    @Body() body: { isEnabled?: boolean; capacityLimit?: number | null; supportedProducts?: string[]; config?: Record<string, unknown> },
    @Req() req: AuthedRequest,
  ) {
    const provider = await this.prisma.provider.findUnique({ where: { code } });
    if (!provider) throw new AppError('NOT_FOUND', 'Provider not found.', HttpStatus.NOT_FOUND);
    const updated = await this.prisma.provider.update({
      where: { id: provider.id },
      data: {
        ...(body.isEnabled !== undefined ? { isEnabled: body.isEnabled } : {}),
        ...(body.capacityLimit !== undefined ? { capacityLimit: body.capacityLimit } : {}),
        ...(body.supportedProducts !== undefined ? { supportedProducts: body.supportedProducts } : {}),
        ...(body.config !== undefined ? { config: body.config as never } : {}),
      },
    });
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.provider.updated',
      resourceType: 'Provider',
      resourceId: code,
      metadata: { isEnabled: body.isEnabled, capacityLimit: body.capacityLimit },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return updated;
  }

  @Get('providers/:code/credentials')
  @RequirePermissions('admin:providers')
  async getCredentialMetadata(@Param('code') code: string) {
    const provider = await this.prisma.provider.findUnique({ where: { code } });
    if (!provider) throw new AppError('NOT_FOUND', 'Provider not found.', HttpStatus.NOT_FOUND);
    const resolved = await this.runtime.resolveCredentials(provider.id, code);
    const def = this.runtime.registry.has(code) ? this.runtime.registry.getDefinition(code) : null;
    const missingFields = def ? this.runtime.registry.missingCredentialFields(code, resolved.payload) : [];
    // NEVER return raw credentials or ciphertext.
    return {
      configured: missingFields.length === 0 && resolved.source !== null,
      source: resolved.source,
      label: resolved.label ?? null,
      rotatedAt: resolved.rotatedAt ?? null,
      lastTestedAt: resolved.lastTestedAt ?? null,
      lastTestStatus: resolved.lastTestStatus ?? null,
      lastTestError: resolved.lastTestError ?? null,
      missingFields,
      requiredFields: def?.requiredCredentialFields ?? [],
      optionalFields: def?.optionalCredentialFields ?? [],
    };
  }

  @Put('providers/:code/credentials')
  @RequireRoles(UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:credentials')
  async saveCredentials(
    @CurrentAuth() auth: AuthContext,
    @Param('code') code: string,
    @Body() body: { label?: string; credentials: Record<string, unknown> },
    @Req() req: AuthedRequest,
  ) {
    const provider = await this.prisma.provider.findUnique({ where: { code } });
    if (!provider) throw new AppError('NOT_FOUND', 'Provider not found.', HttpStatus.NOT_FOUND);
    if (!body?.credentials || typeof body.credentials !== 'object') {
      throw new AppError('VALIDATION_FAILED', 'Credentials payload is required.', HttpStatus.BAD_REQUEST);
    }
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body.credentials)) {
      if (typeof v === 'string') {
        const trimmed = v.trim();
        if (trimmed !== '') cleaned[k] = trimmed;
      } else if (v !== undefined && v !== null) {
        cleaned[k] = v;
      }
    }
    if (this.runtime.registry.has(code)) {
      const missing = this.runtime.registry.missingCredentialFields(code, cleaned);
      if (missing.length > 0) {
        throw new AppError(
          'VALIDATION_FAILED',
          `Missing required credential fields for ${provider.name}: ${missing.join(', ')}.`,
          HttpStatus.BAD_REQUEST,
        );
      }
    }
    const label = body.label?.trim() || 'default';
    const encryptedPayload = this.appConfig.cipher.encryptJson(cleaned);

    await this.prisma.providerCredential.upsert({
      where: { providerId_label: { providerId: provider.id, label } },
      update: { encryptedPayload, isActive: true, rotatedAt: new Date(), createdById: auth.userId },
      create: { providerId: provider.id, label, encryptedPayload, isActive: true, createdById: auth.userId },
    });

    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.provider.credentials_updated',
      resourceType: 'Provider',
      resourceId: code,
      metadata: { label, keys: Object.keys(cleaned) },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    return { saved: true, label };
  }

  @Post('providers/:code/test')
  @RequirePermissions('admin:providers')
  async testProvider(@CurrentAuth() auth: AuthContext, @Param('code') code: string, @Req() req: AuthedRequest) {
    const provider = await this.prisma.provider.findUnique({ where: { code } });
    if (!provider) throw new AppError('NOT_FOUND', 'Provider not found.', HttpStatus.NOT_FOUND);
    const resolved = await this.runtime.resolveCredentials(provider.id, code);
    const now = new Date();
    if (!resolved.payload) {
      await this.prisma.provider.update({
        where: { id: provider.id },
        data: { healthStatus: 'UNCONFIGURED', lastHealthCheckAt: now, lastHealthError: 'No credentials configured.' },
      });
      return { status: 'UNCONFIGURED', message: 'Awaiting credentials.' };
    }
    try {
      const adapter = this.runtime.registry.createAdapter(code, resolved.payload);
      const result = await adapter.testConnection();
      await this.prisma.provider.update({
        where: { id: provider.id },
        data: {
          healthStatus: result.status,
          lastHealthCheckAt: now,
          lastHealthError: null,
          lastHealthLatencyMs: result.latencyMs,
        },
      });
      await this.prisma.providerCredential.updateMany({
        where: { providerId: provider.id, isActive: true },
        data: { lastTestedAt: now, lastTestStatus: result.status, lastTestError: null },
      });
      await this.audit.log({
        actorId: auth.userId,
        action: 'admin.provider.tested',
        resourceType: 'Provider',
        resourceId: code,
        metadata: { status: result.status, latencyMs: result.latencyMs },
        ipAddress: req.ip,
        requestId: req.requestId,
      });
      return result;
    } catch (err) {
      const message = (err as Error).message;
      await this.prisma.provider.update({
        where: { id: provider.id },
        data: { healthStatus: 'OUTAGE', lastHealthCheckAt: now, lastHealthError: message },
      });
      await this.prisma.providerCredential.updateMany({
        where: { providerId: provider.id, isActive: true },
        data: { lastTestedAt: now, lastTestStatus: 'FAILED', lastTestError: message },
      });
      return { status: 'OUTAGE', message, checkedAt: now };
    }
  }

  @Post('providers/:code/regions')
  @RequirePermissions('admin:providers')
  async upsertRegion(
    @Param('code') code: string,
    @Body() body: { code: string; displayName: string; providerRegionCode: string; isEnabled?: boolean },
  ) {
    const provider = await this.prisma.provider.findUnique({ where: { code } });
    if (!provider) throw new AppError('NOT_FOUND', 'Provider not found.', HttpStatus.NOT_FOUND);
    return this.prisma.providerRegion.upsert({
      where: { providerId_code: { providerId: provider.id, code: body.code } },
      update: { displayName: body.displayName, providerRegionCode: body.providerRegionCode, isEnabled: body.isEnabled ?? true },
      create: { providerId: provider.id, code: body.code, displayName: body.displayName, providerRegionCode: body.providerRegionCode, isEnabled: body.isEnabled ?? true },
    });
  }

  // ────────────────────────── Products & Pricing ──────────────────────────

  @Get('products')
  @RequirePermissions('admin:read')
  async listAdminProducts() {
    return this.prisma.product.findMany({ include: { features: { orderBy: { sortOrder: 'asc' } } }, orderBy: { sortOrder: 'asc' } });
  }

  @Patch('products/:code')
  @RequirePermissions('admin:write')
  async updateProduct(
    @Param('code') code: string,
    @Body() body: { name?: string; tagline?: string; description?: string; isActive?: boolean; providerCodes?: string[] },
  ) {
    return this.prisma.product.update({
      where: { code },
      data: {
        ...(body.name ? { name: body.name } : {}),
        ...(body.tagline !== undefined ? { tagline: body.tagline } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
        ...(body.providerCodes ? { providerCodes: body.providerCodes } : {}),
      },
    });
  }

  @Get('plans')
  @RequirePermissions('admin:read')
  async listPlans() {
    const [plans, activeSubCounts, totalSubCounts] = await Promise.all([
      this.prisma.subscriptionPlan.findMany({
        include: { _count: { select: { databaseInstances: true } } },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
      this.prisma.subscription.groupBy({
        by: ['planId'],
        where: { status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE', 'INCOMPLETE'] } },
        _count: { _all: true },
      }),
      this.prisma.subscription.groupBy({
        by: ['planId'],
        _count: { _all: true },
      }),
    ]);
    const activeMap = new Map(activeSubCounts.map((r) => [r.planId, r._count._all]));
    const totalMap = new Map(totalSubCounts.map((r) => [r.planId, r._count._all]));
    return plans.map((p) => ({
      ...p,
      annualDiscountPercent: Number(p.annualDiscountPercent),
      annualPriceCents:
        p.monthlyPriceCents !== null ? annualPriceCents(p.monthlyPriceCents, Number(p.annualDiscountPercent)) : null,
      activeSubscriptionCount: activeMap.get(p.id) ?? 0,
      totalSubscriptionCount: totalMap.get(p.id) ?? 0,
      databaseInstanceCount: p._count.databaseInstances,
    }));
  }

  @Post('plans')
  @RequirePermissions('admin:pricing')
  async createPlan(@CurrentAuth() auth: AuthContext, @Body() rawInput: unknown, @Req() req: AuthedRequest) {
    const input = planInputSchema.parse(rawInput);
    const existing = await this.prisma.subscriptionPlan.findUnique({ where: { code: input.code } });
    if (existing) {
      throw new AppError('CONFLICT', `A plan with code "${input.code}" already exists.`, HttpStatus.CONFLICT);
    }

    const storageGb = Math.max(1, Math.round(input.entitlements.includedStorageGb ?? 20));
    const providerMappings =
      input.providerMappings.length > 0
        ? input.providerMappings
        : [
            { providerCode: 'orbit-cloud', engine: 'POSTGRESQL' as const, providerTier: 'starter', estimatedMonthlyCostCents: 250, storageGb },
            { providerCode: 'orbit-cloud', engine: 'MYSQL' as const, providerTier: 'starter', estimatedMonthlyCostCents: 250, storageGb },
            { providerCode: 'orbit-cloud', engine: 'MONGODB' as const, providerTier: 'starter', estimatedMonthlyCostCents: 250, storageGb },
          ];

    const created = await this.prisma.subscriptionPlan.create({
      data: {
        code: input.code,
        name: sanitizePlainText(input.name, 60),
        description: input.description ? sanitizePlainText(input.description, 400) : null,
        monthlyPriceCents: input.monthlyPriceCents,
        dailyPriceCents: input.dailyPriceCents ?? null,
        weeklyPriceCents: input.weeklyPriceCents ?? null,
        annualDiscountPercent: input.annualDiscountPercent,
        isCustomPricing: input.isCustomPricing,
        isActive: input.isActive,
        isPublic: input.isPublic,
        sortOrder: input.sortOrder,
        entitlements: input.entitlements as never,
        overageRates: input.overageRates as never,
        providerMappings: providerMappings as never,
      },
    });

    // If this plan code was previously deleted by admin, remove it from deletedPlanCodes
    const deletedSetting = await this.prisma.systemSetting.findUnique({ where: { key: 'billing.deletedPlanCodes' } });
    if (Array.isArray(deletedSetting?.value) && (deletedSetting!.value as unknown[]).includes(created.code)) {
      const next = (deletedSetting!.value as unknown[]).map(String).filter((c) => c !== created.code);
      await this.prisma.systemSetting.update({
        where: { key: 'billing.deletedPlanCodes' },
        data: { value: next as never, updatedById: auth.userId },
      });
    }

    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.plan.created',
      resourceType: 'SubscriptionPlan',
      resourceId: created.code,
      metadata: {
        name: created.name,
        monthlyPriceCents: created.monthlyPriceCents,
        dailyPriceCents: created.dailyPriceCents,
        weeklyPriceCents: created.weeklyPriceCents,
      },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return created;
  }

  @Patch('plans/:code')
  @RequirePermissions('admin:pricing')
  async updatePlan(
    @CurrentAuth() auth: AuthContext,
    @Param('code') code: string,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthedRequest,
  ) {
    const priceChanged =
      body.monthlyPriceCents !== undefined ||
      body.dailyPriceCents !== undefined ||
      body.weeklyPriceCents !== undefined ||
      body.annualDiscountPercent !== undefined;
    const updated = await this.prisma.subscriptionPlan.update({
      where: { code },
      data: {
        ...(body.name !== undefined ? { name: sanitizePlainText(String(body.name), 60) } : {}),
        ...(body.description !== undefined
          ? { description: body.description ? sanitizePlainText(String(body.description), 400) : null }
          : {}),
        ...(body.monthlyPriceCents !== undefined ? { monthlyPriceCents: body.monthlyPriceCents as number | null } : {}),
        ...(body.dailyPriceCents !== undefined ? { dailyPriceCents: body.dailyPriceCents as number | null } : {}),
        ...(body.weeklyPriceCents !== undefined ? { weeklyPriceCents: body.weeklyPriceCents as number | null } : {}),
        ...(body.annualDiscountPercent !== undefined ? { annualDiscountPercent: Number(body.annualDiscountPercent) } : {}),
        ...(body.isCustomPricing !== undefined ? { isCustomPricing: Boolean(body.isCustomPricing) } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: Number(body.sortOrder) } : {}),
        ...(priceChanged
          ? {
              paypalDailyPlanId: null,
              paypalWeeklyPlanId: null,
              paypalMonthlyPlanId: null,
              paypalAnnualPlanId: null,
              flutterwaveMonthlyPlanId: null,
              flutterwaveAnnualPlanId: null,
            }
          : {}),
        ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
        ...(body.isPublic !== undefined ? { isPublic: Boolean(body.isPublic) } : {}),
        ...(body.entitlements !== undefined ? { entitlements: body.entitlements as never } : {}),
        ...(body.overageRates !== undefined ? { overageRates: body.overageRates as never } : {}),
        ...(body.providerMappings !== undefined ? { providerMappings: body.providerMappings as never } : {}),
      },
    });
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.plan.updated',
      resourceType: 'SubscriptionPlan',
      resourceId: code,
      metadata: { fields: Object.keys(body) },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return updated;
  }

  @Delete('plans/:code')
  @RequirePermissions('admin:pricing')
  async deletePlan(@CurrentAuth() auth: AuthContext, @Param('code') code: string, @Req() req: AuthedRequest) {
    if (code === 'custom-assigned') {
      throw new AppError(
        'CONFLICT',
        'The internal "custom-assigned" template is required for Admin Custom Plan Assignment and cannot be deleted.',
        HttpStatus.CONFLICT,
      );
    }
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code } });
    if (!plan) {
      throw new AppError('NOT_FOUND', 'Subscription plan not found.', HttpStatus.NOT_FOUND);
    }

    const activeCount = await this.prisma.subscription.count({
      where: {
        planId: plan.id,
        status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE', 'INCOMPLETE'] },
      },
    });
    if (activeCount > 0) {
      throw new AppError(
        'CONFLICT',
        `Cannot delete "${plan.name}" while ${activeCount} active or pending subscription(s) use it. Disable the plan to hide it from new signups, or move those organizations to another plan first.`,
        HttpStatus.CONFLICT,
      );
    }

    // Reassign any historical CANCELED subscription rows to custom-assigned so invoices & billing audit history stay intact
    const historicalCount = await this.prisma.subscription.count({ where: { planId: plan.id } });
    if (historicalCount > 0) {
      let archiveTarget = await this.prisma.subscriptionPlan.findUnique({ where: { code: 'custom-assigned' } });
      if (!archiveTarget) {
        archiveTarget = await this.prisma.subscriptionPlan.findFirst({ where: { id: { not: plan.id } } });
      }
      if (!archiveTarget) {
        throw new AppError(
          'CONFLICT',
          `Cannot delete "${plan.name}" because it is the only remaining plan referenced by historical subscription records.`,
          HttpStatus.CONFLICT,
        );
      }
      await this.prisma.subscription.updateMany({
        where: { planId: plan.id },
        data: { planId: archiveTarget.id },
      });
    }

    await this.prisma.subscriptionPlan.delete({ where: { id: plan.id } });

    // Persist deletion so idempotent startup seed never recreates a deleted baseline plan
    const deletedSetting = await this.prisma.systemSetting.findUnique({ where: { key: 'billing.deletedPlanCodes' } });
    const existingDeleted = Array.isArray(deletedSetting?.value)
      ? (deletedSetting!.value as unknown[]).map(String)
      : [];
    const nextDeleted = Array.from(new Set([...existingDeleted, plan.code]));
    await this.prisma.systemSetting.upsert({
      where: { key: 'billing.deletedPlanCodes' },
      update: { value: nextDeleted as never, updatedById: auth.userId },
      create: {
        key: 'billing.deletedPlanCodes',
        value: nextDeleted as never,
        description: 'Subscription plan codes explicitly deleted by an administrator.',
        updatedById: auth.userId,
      },
    });

    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.plan.deleted',
      resourceType: 'SubscriptionPlan',
      resourceId: plan.code,
      metadata: { name: plan.name, archivedHistoricalSubscriptions: historicalCount },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    return { deleted: true, code: plan.code, name: plan.name };
  }

  // ────────────────────────── Commerce, Costs & Usage ──────────────────────────

  @Get('subscriptions')
  @RequirePermissions('admin:read')
  async listSubscriptions() {
    return this.prisma.subscription.findMany({
      include: {
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            billingEmail: true,
            owner: { select: { name: true, email: true } },
          },
        },
        plan: {
          select: {
            code: true,
            name: true,
            monthlyPriceCents: true,
            dailyPriceCents: true,
            weeklyPriceCents: true,
            isCustomPricing: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
  }

  /**
   * Assign a custom-priced plan directly to any client organization.
   * Admin can enter any USD price (including $0 complimentary or custom enterprise figures),
   * pick the billing interval, and choose either AWAITING_PAYMENT (client checks out via card)
   * or ACTIVE_NOW (activates immediately). Automatically emails the client.
   */
  @Post('subscriptions/assign')
  @RequirePermissions('admin:write')
  async assignClientPlan(
    @CurrentAuth() auth: AuthContext,
    @Body()
    body: {
      organizationId: string;
      planCode?: string;
      customPriceCents: number;
      interval?: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ANNUAL';
      activationMode?: 'AWAITING_PAYMENT' | 'ACTIVE_NOW';
      note?: string;
      sendEmail?: boolean;
    },
    @Req() req: AuthedRequest,
  ) {
    const orgId = body?.organizationId?.trim();
    if (!orgId) {
      throw new AppError('VALIDATION_FAILED', 'Client organizationId is required.', HttpStatus.BAD_REQUEST);
    }
    const rawPriceCents = Number(body?.customPriceCents);
    if (!Number.isFinite(rawPriceCents) || rawPriceCents < 0 || rawPriceCents > 100_000_000) {
      throw new AppError('VALIDATION_FAILED', 'Enter a valid USD price (>= $0.00).', HttpStatus.BAD_REQUEST);
    }
    const customPriceCents = Math.round(rawPriceCents);
    const interval: PayPalBillingInterval =
      body?.interval === 'DAILY' || body?.interval === 'WEEKLY' || body?.interval === 'ANNUAL' || body?.interval === 'MONTHLY'
        ? body.interval
        : 'MONTHLY';
    const activationMode =
      customPriceCents === 0 ? 'ACTIVE_NOW' : body?.activationMode === 'ACTIVE_NOW' ? 'ACTIVE_NOW' : 'AWAITING_PAYMENT';
    const planCode = body?.planCode?.trim() || 'custom-assigned';
    const note = body?.note ? sanitizePlainText(body.note, 1500) : undefined;

    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      include: { owner: { select: { id: true, name: true, email: true } } },
    });
    if (!org || org.deletedAt) {
      throw new AppError('NOT_FOUND', 'Client organization not found.', HttpStatus.NOT_FOUND);
    }

    let plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: planCode } });
    if (!plan && planCode === 'custom-assigned') {
      plan = await this.prisma.subscriptionPlan.create({
        data: {
          code: 'custom-assigned',
          name: 'Custom Plan',
          description: 'Tailored USD infrastructure plan assigned directly by Database Orbit administration.',
          monthlyPriceCents: null,
          annualDiscountPercent: 0,
          isCustomPricing: true,
          isActive: true,
          isPublic: false,
          sortOrder: 6,
          entitlements: {
            maxDatabaseInstances: null,
            includedStorageGb: null,
            includedTransferGb: null,
            features: [
              'Custom admin-negotiated USD pricing',
              'Dedicated Database Orbit Cloud instances',
              'PostgreSQL 16, MySQL 8.0 & MongoDB 7 support',
              'Automated backups & live resource telemetry',
              'Priority engineering support & PDF invoicing',
            ],
            backups: 'CUSTOM',
            monitoring: 'CUSTOM',
            support: 'ENTERPRISE',
            teamCollaboration: true,
            highAvailabilityOptions: true,
          } as never,
          overageRates: { storagePerGbCents: 0, transferPerGbCents: 0, extraInstanceCents: 0 } as never,
          providerMappings: [
            { providerCode: 'orbit-cloud', engine: 'POSTGRESQL', providerTier: 'professional', estimatedMonthlyCostCents: 3500, storageGb: 200 },
            { providerCode: 'orbit-cloud', engine: 'MYSQL', providerTier: 'professional', estimatedMonthlyCostCents: 3500, storageGb: 200 },
            { providerCode: 'orbit-cloud', engine: 'MONGODB', providerTier: 'professional', estimatedMonthlyCostCents: 3500, storageGb: 200 },
          ] as never,
        },
      });
    }
    if (!plan) {
      throw new AppError('NOT_FOUND', `Plan "${planCode}" not found.`, HttpStatus.NOT_FOUND);
    }

    const now = new Date();
    const periodEnd = new Date(now.getTime() + billingIntervalDurationMs(interval));
    const nextStatus = activationMode === 'ACTIVE_NOW' ? 'ACTIVE' : 'INCOMPLETE';

    const existingSub = await this.prisma.subscription.findFirst({
      where: { organizationId: org.id },
      orderBy: { updatedAt: 'desc' },
    });

    const subscription = existingSub
      ? await this.prisma.subscription.update({
          where: { id: existingSub.id },
          data: {
            planId: plan.id,
            status: nextStatus,
            interval,
            customPriceCents,
            paymentProvider: activationMode === 'ACTIVE_NOW' && customPriceCents === 0 ? 'ADMIN_GRANT' : 'PAYPAL',
            currentPeriodStart: activationMode === 'ACTIVE_NOW' ? now : existingSub.currentPeriodStart,
            currentPeriodEnd: activationMode === 'ACTIVE_NOW' ? periodEnd : existingSub.currentPeriodEnd,
            autoRenew: activationMode === 'AWAITING_PAYMENT',
            cancelAtPeriodEnd: false,
            canceledAt: null,
            pastDueSince: null,
            paymentRetryCount: 0,
          },
          include: {
            organization: { select: { id: true, name: true, billingEmail: true, owner: { select: { name: true, email: true } } } },
            plan: true,
          },
        })
      : await this.prisma.subscription.create({
          data: {
            organizationId: org.id,
            planId: plan.id,
            status: nextStatus,
            interval,
            customPriceCents,
            paymentProvider: activationMode === 'ACTIVE_NOW' && customPriceCents === 0 ? 'ADMIN_GRANT' : 'PAYPAL',
            currentPeriodStart: activationMode === 'ACTIVE_NOW' ? now : null,
            currentPeriodEnd: activationMode === 'ACTIVE_NOW' ? periodEnd : null,
            autoRenew: activationMode === 'AWAITING_PAYMENT',
          },
          include: {
            organization: { select: { id: true, name: true, billingEmail: true, owner: { select: { name: true, email: true } } } },
            plan: true,
          },
        });

    // Ensure no older subscription rows shadow this newly assigned custom subscription
    await this.prisma.subscription.updateMany({
      where: { organizationId: org.id, id: { not: subscription.id }, status: { not: 'CANCELED' } },
      data: { status: 'CANCELED', canceledAt: now, autoRenew: false },
    });

    await this.audit.log({
      actorId: auth.userId,
      organizationId: org.id,
      action: 'admin.subscription.assigned',
      resourceType: 'Subscription',
      resourceId: subscription.id,
      metadata: { planCode: plan.code, customPriceCents, interval, activationMode, ...(note ? { note } : {}) },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    const formattedUsd = `$${(customPriceCents / 100).toFixed(2)} USD/${interval.toLowerCase()}`;
    await this.notifications.create({
      organizationId: org.id,
      userId: org.owner?.id,
      type: 'billing.custom_plan_assigned',
      title:
        activationMode === 'ACTIVE_NOW'
          ? `Custom ${plan.name} (${formattedUsd}) activated`
          : `Custom ${plan.name} (${formattedUsd}) assigned`,
      body:
        note ||
        (activationMode === 'ACTIVE_NOW'
          ? `Your workspace "${org.name}" has been assigned an active ${plan.name} at ${formattedUsd}.`
          : `An administrator assigned a custom ${plan.name} (${formattedUsd}) to "${org.name}". Open Billing to activate.`),
      metadata: {
        subscriptionId: subscription.id,
        planCode: plan.code,
        customPriceCents,
        interval,
        href:
          activationMode === 'ACTIVE_NOW'
            ? `/dashboard/billing?org=${encodeURIComponent(org.id)}`
            : `/dashboard/billing?org=${encodeURIComponent(org.id)}&payCustom=1`,
      },
      sendEmail: false,
    });

    const recipient = org.billingEmail || org.owner?.email;
    let emailResult: unknown = null;
    if (body?.sendEmail !== false && recipient) {
      emailResult = await this.emailService
        .sendCustomPlanAssignedEmail({
          to: recipient,
          clientName: org.owner?.name,
          organizationId: org.id,
          organizationName: org.name,
          planName: plan.name,
          amountCents: customPriceCents,
          interval,
          activatedNow: activationMode === 'ACTIVE_NOW',
          periodEndDate:
            activationMode === 'ACTIVE_NOW'
              ? periodEnd.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: '2-digit', timeZone: 'UTC' })
              : undefined,
          note,
        })
        .catch((err) => ({ sent: false, message: (err as Error).message }));
    }

    return { subscription, emailResult };
  }

  /**
   * Assign a zero-invoice Free Trial to any client organization with explicit Start & End dates.
   * Never creates any Invoice, Payment, or BillingLedgerEntry record and never triggers card charges.
   */
  @Post('subscriptions/assign-free-trial')
  @RequirePermissions('admin:write')
  async assignFreeTrial(
    @CurrentAuth() auth: AuthContext,
    @Body()
    body: {
      organizationId: string;
      startDate: string;
      endDate: string;
      note?: string;
      sendEmail?: boolean;
      /** Optional Cloud VPS to deploy for the trial; auto-bills the default saved card when the trial ends. */
      vps?: {
        planCode: string;
        osCode: string;
        region: string;
        interval?: 'MONTHLY' | 'ANNUAL';
        label?: string;
        username?: string;
        rootPassword?: string;
      };
    },
    @Req() req: AuthedRequest,
  ) {
    const orgId = body?.organizationId?.trim();
    if (!orgId) {
      throw new AppError('VALIDATION_FAILED', 'Client organizationId is required.', HttpStatus.BAD_REQUEST);
    }

    const rawStart = String(body?.startDate ?? '').trim();
    const rawEnd = String(body?.endDate ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawStart) || !/^\d{4}-\d{2}-\d{2}$/.test(rawEnd)) {
      throw new AppError('VALIDATION_FAILED', 'Valid startDate and endDate (YYYY-MM-DD) are required.', HttpStatus.BAD_REQUEST);
    }

    const startAt = new Date(`${rawStart}T00:00:00.000Z`);
    const endAt = new Date(`${rawEnd}T23:59:59.999Z`);
    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
      throw new AppError('VALIDATION_FAILED', 'Invalid trial start or end date.', HttpStatus.BAD_REQUEST);
    }
    if (endAt.getTime() <= startAt.getTime()) {
      throw new AppError('VALIDATION_FAILED', 'Trial end date must be after the start date.', HttpStatus.BAD_REQUEST);
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      include: { owner: { select: { id: true, name: true, email: true } } },
    });
    if (!org || org.deletedAt) {
      throw new AppError('NOT_FOUND', 'Client organization not found.', HttpStatus.NOT_FOUND);
    }

    const note = body?.note ? sanitizePlainText(body.note, 1500) : undefined;

    // Deploy the chosen trial VPS first so any validation/provisioning error aborts before the trial is recorded.
    const trialVps = body?.vps?.planCode
      ? await this.vpsService.createAdminTrialServer({
          actorId: auth.userId,
          organizationId: org.id,
          planCode: String(body.vps.planCode).trim(),
          osCode: String(body.vps.osCode ?? '').trim(),
          region: String(body.vps.region ?? '').trim(),
          interval: body.vps.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY',
          label: body.vps.label,
          username: body.vps.username,
          rootPassword: body.vps.rootPassword,
          trialStart: startAt,
          trialEnd: endAt,
          ipAddress: req.ip,
          requestId: req.requestId,
        })
      : null;

    let trialPlan = await this.prisma.subscriptionPlan.findUnique({ where: { code: 'free-trial' } });
    if (!trialPlan) {
      trialPlan = await this.prisma.subscriptionPlan.create({
        data: {
          code: 'free-trial',
          name: 'Free Trial',
          description: 'Complimentary Free Trial access assigned by Database Orbit administration — no invoice or charge.',
          monthlyPriceCents: 0,
          annualDiscountPercent: 0,
          isCustomPricing: true,
          isActive: true,
          isPublic: false,
          sortOrder: 7,
          entitlements: {
            maxDatabaseInstances: null,
            includedStorageGb: null,
            includedTransferGb: null,
            features: [
              'Complimentary Free Trial — $0.00 USD',
              'No invoice generated & no automatic card charge',
              'Custom start & end date managed by Database Orbit',
              'Full Cloud VPS workspace access during trial period',
            ],
            backups: 'CUSTOM',
            monitoring: 'CUSTOM',
            support: 'PRIORITY',
            teamCollaboration: true,
            highAvailabilityOptions: true,
          } as never,
          overageRates: { storagePerGbCents: 0, transferPerGbCents: 0, extraInstanceCents: 0 } as never,
          providerMappings: [] as never,
        },
      });
    }

    const now = new Date();
    const existingSub = await this.prisma.subscription.findFirst({
      where: { organizationId: org.id },
      orderBy: { updatedAt: 'desc' },
    });

    const subscription = existingSub
      ? await this.prisma.subscription.update({
          where: { id: existingSub.id },
          data: {
            planId: trialPlan.id,
            status: 'TRIALING',
            interval: 'MONTHLY',
            customPriceCents: 0,
            paymentProvider: 'ADMIN_TRIAL',
            currentPeriodStart: startAt,
            currentPeriodEnd: endAt,
            autoRenew: false,
            cancelAtPeriodEnd: true,
            canceledAt: null,
            pastDueSince: null,
            paymentRetryCount: 0,
            lastAutoChargeError: null,
          },
          include: {
            organization: { select: { id: true, name: true, billingEmail: true, owner: { select: { name: true, email: true } } } },
            plan: true,
          },
        })
      : await this.prisma.subscription.create({
          data: {
            organizationId: org.id,
            planId: trialPlan.id,
            status: 'TRIALING',
            interval: 'MONTHLY',
            customPriceCents: 0,
            paymentProvider: 'ADMIN_TRIAL',
            currentPeriodStart: startAt,
            currentPeriodEnd: endAt,
            autoRenew: false,
            cancelAtPeriodEnd: true,
          },
          include: {
            organization: { select: { id: true, name: true, billingEmail: true, owner: { select: { name: true, email: true } } } },
            plan: true,
          },
        });

    await this.prisma.subscription.updateMany({
      where: { organizationId: org.id, id: { not: subscription.id }, status: { not: 'CANCELED' } },
      data: { status: 'CANCELED', canceledAt: now, autoRenew: false },
    });

    const durationDays = Math.max(1, Math.round((endAt.getTime() - startAt.getTime()) / (24 * 60 * 60 * 1000)));
    const startLabel = startAt.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: '2-digit', timeZone: 'UTC' });
    const endLabel = endAt.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: '2-digit', timeZone: 'UTC' });

    const autoBillingSentence = trialVps
      ? ` Your Free Trial includes a Cloud VPS (${trialVps.vps.plan.name} · ${trialVps.vps.os.name}). When the trial ends on ${endLabel}, ${
          trialVps.autoBilling.hasSavedCard
            ? `your saved ${trialVps.autoBilling.cardBrand ?? 'card'} ending in ${trialVps.autoBilling.cardLast4 ?? '****'} will be charged $${(trialVps.autoBilling.priceCents / 100).toFixed(2)} USD per ${trialVps.autoBilling.interval === 'ANNUAL' ? 'year' : 'month'} automatically to keep your server running`
            : `please add a payment card in Payment Settings so $${(trialVps.autoBilling.priceCents / 100).toFixed(2)} USD per ${trialVps.autoBilling.interval === 'ANNUAL' ? 'year' : 'month'} can be charged automatically to keep your server running`
        }. You can cancel the server anytime before then.`
      : '';
    const emailNote = trialVps ? `${note ? `${note}\n\n` : ''}${autoBillingSentence.trim()}` : note;

    await this.audit.log({
      actorId: auth.userId,
      organizationId: org.id,
      action: 'admin.subscription.assigned',
      resourceType: 'Subscription',
      resourceId: subscription.id,
      metadata: {
        planCode: trialPlan.code,
        isFreeTrial: true,
        noInvoice: true,
        startDate: rawStart,
        endDate: rawEnd,
        durationDays,
        ...(note ? { note } : {}),
      },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    await this.notifications.create({
      organizationId: org.id,
      userId: org.owner?.id,
      type: 'billing.free_trial_assigned',
      title: `Free Trial assigned (${startLabel} – ${endLabel})`,
      body:
        note ||
        `Your workspace "${org.name}" has been granted a Free Trial from ${startLabel} to ${endLabel} (${durationDays} day${durationDays === 1 ? '' : 's'}) with no invoice or charge.${autoBillingSentence}`,
      metadata: {
        subscriptionId: subscription.id,
        planCode: trialPlan.code,
        startDate: rawStart,
        endDate: rawEnd,
        noInvoice: true,
        href: `/dashboard/billing?org=${encodeURIComponent(org.id)}`,
      },
      sendEmail: false,
    });

    const recipient = org.billingEmail || org.owner?.email;
    let emailResult: unknown = null;
    if (body?.sendEmail !== false && recipient) {
      emailResult = await this.emailService
        .sendFreeTrialAssignedEmail({
          to: recipient,
          clientName: org.owner?.name,
          organizationId: org.id,
          organizationName: org.name,
          startDateLabel: startLabel,
          endDateLabel: endLabel,
          durationDays,
          note: emailNote,
        })
        .catch((err) => ({ sent: false, message: (err as Error).message }));
    }

    return { subscription, emailResult, noInvoice: true, vps: trialVps?.vps ?? null, autoBilling: trialVps?.autoBilling ?? null };
  }

  @Post('subscriptions/:id/cancel')
  @RequirePermissions('admin:write')
  async cancelSubscriptionByAdmin(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Req() req: AuthedRequest,
  ) {
    const sub = await this.prisma.subscription.findUnique({
      where: { id },
      include: { plan: true, organization: { select: { id: true, name: true } } },
    });
    if (!sub) {
      throw new AppError('NOT_FOUND', 'Subscription not found.', HttpStatus.NOT_FOUND);
    }
    const updated = await this.prisma.subscription.update({
      where: { id: sub.id },
      data: {
        status: 'CANCELED',
        autoRenew: false,
        cancelAtPeriodEnd: false,
        canceledAt: new Date(),
      },
      include: {
        organization: { select: { id: true, name: true, billingEmail: true, owner: { select: { name: true, email: true } } } },
        plan: true,
      },
    });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: sub.organizationId,
      action: 'admin.subscription.canceled',
      resourceType: 'Subscription',
      resourceId: sub.id,
      metadata: { planCode: sub.plan.code, previousStatus: sub.status },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { subscription: updated };
  }

  @Get('payments')
  @RequirePermissions('admin:read')
  async listPayments() {
    return this.prisma.payment.findMany({
      include: { organization: { select: { name: true } }, invoice: { select: { number: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  @Post('payments/:id/refund')
  @RequirePermissions('admin:write')
  async refundPayment(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { amountCents?: number; reason?: string },
    @Req() req: AuthedRequest,
  ) {
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) {
      throw new AppError('NOT_FOUND', 'Payment not found.', HttpStatus.NOT_FOUND);
    }

    let refund: { id: string; amount: number; status?: string | null };
    if (payment.externalTransactionId && payment.paymentProvider === 'PAYPAL') {
      const saleId = payment.externalTransactionId.replace(/^pp_sale_/, '');
      refund = await this.appConfig.paypal.refundSale({
        saleId,
        amountCents: body.amountCents,
        reason: body.reason,
      });
      const refundedTotal = payment.refundedCents + (body.amountCents ?? payment.amountCents);
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          refundedCents: Math.min(payment.amountCents, refundedTotal),
          status: refundedTotal >= payment.amountCents ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
        },
      });
      const key = ledgerKey('paypal-refund', refund.id);
      await this.prisma.billingLedgerEntry.upsert({
        where: { idempotencyKey: key },
        update: {},
        create: {
          organizationId: payment.organizationId,
          type: 'REFUND',
          amountCents: -Math.abs(body.amountCents ?? payment.amountCents),
          currency: payment.currency,
          description: `PayPal refund ${refund.id}`,
          referenceType: 'Payment',
          referenceId: payment.id,
          idempotencyKey: key,
          isFinal: true,
        },
      });
    } else if (payment.externalTransactionId && payment.paymentProvider === 'FLUTTERWAVE') {
      const txId = payment.externalTransactionId.replace(/^flw_tx_/, '');
      refund = await this.appConfig.flutterwave.createRefund({
        transactionId: txId,
        amountCents: body.amountCents,
      });
      const refundedTotal = payment.refundedCents + (body.amountCents ?? payment.amountCents);
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          refundedCents: Math.min(payment.amountCents, refundedTotal),
          status: refundedTotal >= payment.amountCents ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
        },
      });
      const key = ledgerKey('flutterwave-refund', refund.id);
      await this.prisma.billingLedgerEntry.upsert({
        where: { idempotencyKey: key },
        update: {},
        create: {
          organizationId: payment.organizationId,
          type: 'REFUND',
          amountCents: -Math.abs(body.amountCents ?? payment.amountCents),
          currency: payment.currency,
          description: `Flutterwave refund ${refund.id}`,
          referenceType: 'Payment',
          referenceId: payment.id,
          idempotencyKey: key,
          isFinal: true,
        },
      });
    } else if (payment.stripePaymentIntentId) {
      refund = await this.appConfig.stripe.createRefund({
        paymentIntentId: payment.stripePaymentIntentId,
        amountCents: body.amountCents,
        reason: 'requested_by_customer',
      });
    } else {
      throw new AppError('NOT_FOUND', 'Refundable payment transaction not found.', HttpStatus.NOT_FOUND);
    }
    await this.audit.log({
      actorId: auth.userId,
      organizationId: payment.organizationId,
      action: 'admin.payment.refund_initiated',
      resourceType: 'Payment',
      resourceId: payment.id,
      reason: body.reason ?? 'Admin refund',
      metadata: { refundId: refund.id, amount: refund.amount },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return refund;
  }

  @Get('invoices')
  @RequirePermissions('admin:read')
  async listInvoices() {
    return this.prisma.invoice.findMany({
      include: { organization: { select: { name: true, owner: { select: { email: true } } } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  @Get('invoices/:id/pdf')
  @RequirePermissions('admin:read')
  async downloadAdminInvoicePdf(@Param('id') id: string, @Res() res: Response) {
    const { buffer, filename } = await this.billingService.renderInvoicePdf(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.send(buffer);
  }

  @Post('invoices/:id/email')
  @RequirePermissions('admin:write')
  async emailAdminInvoice(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { email?: string },
  ) {
    return this.billingService.sendInvoiceByEmail(id, {
      toEmail: body?.email,
      actorId: auth.userId,
    });
  }

  @Get('usage')
  @RequirePermissions('admin:read')
  async listPlatformUsage() {
    const rows = await this.prisma.usageSummary.findMany({
      include: { organization: { select: { name: true } } },
      orderBy: { periodStart: 'desc' },
      take: 100,
    });
    return rows.map((r) => ({ ...r, quantity: Number(r.quantity) }));
  }

  @Get('infrastructure-costs')
  @RequirePermissions('admin:read')
  async infrastructureCosts() {
    const [costs, paidInvoices] = await Promise.all([
      this.prisma.providerCost.findMany({
        include: { provider: { select: { code: true, name: true } }, organization: { select: { name: true } } },
        orderBy: { periodStart: 'desc' },
        take: 100,
      }),
      this.prisma.invoice.findMany({ where: { status: 'PAID' } }),
    ]);
    const totalProviderCostCents = costs.reduce((a, c) => a + c.amountCents, 0);
    const totalRetailRevenueCents = paidInvoices.reduce((a, i) => a + i.amountPaidCents, 0);
    return {
      summary: estimateMargin(totalRetailRevenueCents, totalProviderCostCents),
      costs,
    };
  }

  // ────────────────────────── Support, Leads, Announcements & Incidents ──────────────────────────

  @Get('support/tickets')
  @RequirePermissions('admin:support')
  async listAdminTickets(@Query('status') status?: string) {
    return this.prisma.supportTicket.findMany({
      where: status ? { status: status as never } : {},
      include: {
        organization: { select: { name: true } },
        createdBy: { select: { name: true, email: true } },
        assignedTo: { select: { id: true, name: true } },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { body: true, createdAt: true, isInternal: true, author: { select: { role: true } } },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
  }

  @Get('support/tickets/:id')
  @RequirePermissions('admin:support')
  async getAdminTicket(@Param('id') id: string) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id },
      include: {
        organization: { select: { id: true, name: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        assignedTo: { select: { id: true, name: true } },
        messages: { include: { author: { select: { id: true, name: true, role: true } } }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!ticket) throw new AppError('NOT_FOUND', 'Ticket not found.', HttpStatus.NOT_FOUND);
    return ticket;
  }

  @Post('support/tickets/:id/messages')
  @RequirePermissions('admin:support')
  async replyTicket(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { body: string; isInternal?: boolean },
  ) {
    const text = sanitizePlainText(body?.body ?? '', 6000);
    if (!text) throw new AppError('VALIDATION_FAILED', 'Message body is required.', HttpStatus.BAD_REQUEST);
    const msg = await this.prisma.supportMessage.create({
      data: { ticketId: id, authorId: auth.userId, body: text, isInternal: Boolean(body.isInternal) },
    });
    let emailResult: { sent: boolean; recipient?: string; message?: string } | null = null;
    if (!body.isInternal) {
      const ticket = await this.prisma.supportTicket.update({
        where: { id },
        data: { status: 'PENDING_CUSTOMER', updatedAt: new Date() },
        include: { createdBy: { select: { name: true, email: true } } },
      });
      if (ticket.createdBy?.email) {
        emailResult = await this.emailService
          .sendSupportTicketReplyEmail({
            to: ticket.createdBy.email,
            name: ticket.createdBy.name || 'Customer',
            ticketId: ticket.id,
            ticketSubject: ticket.subject,
            replyAuthor: auth.name || 'Database Orbit Support',
            replyBody: text,
          })
          .catch((err) => ({ sent: false, recipient: ticket.createdBy.email, message: (err as Error).message }));
      }
      await this.notifications
        .create({
          organizationId: ticket.organizationId,
          userId: ticket.createdById,
          type: 'support.reply',
          title: `Support replied: ${ticket.subject}`,
          body: text.slice(0, 220),
          metadata: { ticketId: ticket.id, href: `/dashboard/support?ticket=${encodeURIComponent(ticket.id)}` },
          sendEmail: false,
        })
        .catch(() => {});
    }
    return { ...msg, emailResult };
  }

  @Post('email/test')
  @RequirePermissions('admin:write')
  async sendTestEmail(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { to?: string },
  ) {
    const target = body?.to?.trim();
    if (!target || !target.includes('@')) {
      throw new AppError('VALIDATION_FAILED', 'A valid recipient email address is required.', HttpStatus.BAD_REQUEST);
    }
    const result = await this.emailService.sendNotificationEmail({
      to: target,
      type: 'platform.test_email',
      title: 'Database Orbit email delivery verified',
      body: `This verification email confirms that Database Orbit transactional email notifications are active and delivering cleanly via ${this.emailService.isConfigured ? 'Resend' : 'the configured mail transport'}.`,
      organizationName: 'Database Orbit Control Plane',
    });
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.email.test',
      resourceType: 'Email',
      resourceId: target,
      metadata: { sent: result.sent, provider: result.provider, messageId: result.messageId },
    });
    return result;
  }

  @Patch('support/tickets/:id')
  @RequirePermissions('admin:support')
  async updateTicket(
    @Param('id') id: string,
    @Body() body: { status?: string; priority?: string; assignedToId?: string | null },
  ) {
    return this.prisma.supportTicket.update({
      where: { id },
      data: {
        ...(body.status ? { status: body.status as never } : {}),
        ...(body.priority ? { priority: body.priority as never } : {}),
        ...(body.assignedToId !== undefined ? { assignedToId: body.assignedToId } : {}),
        ...(body.status === 'RESOLVED' ? { resolvedAt: new Date() } : {}),
        ...(body.status === 'CLOSED' ? { closedAt: new Date() } : {}),
      },
    });
  }

  @Get('leads')
  @RequirePermissions('admin:read')
  async listLeads() {
    return this.prisma.contactSalesLead.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
  }

  @Get('leads/:id')
  @RequirePermissions('admin:read')
  async getLead(@Param('id') id: string) {
    const lead = await this.prisma.contactSalesLead.findUnique({ where: { id } });
    if (!lead) throw new AppError('NOT_FOUND', 'Inquiry not found.', HttpStatus.NOT_FOUND);
    const replies = await this.prisma.auditLog.findMany({
      where: {
        action: { in: ['admin.lead.replied', 'guest.lead.message'] },
        resourceType: 'ContactSalesLead',
        resourceId: id,
      },
      orderBy: { createdAt: 'asc' },
    });
    return { ...lead, replies };
  }

  @Patch('leads/:id')
  @RequirePermissions('admin:support')
  async updateLead(
    @Param('id') id: string,
    @Body() body: { status?: 'NEW' | 'CONTACTED' | 'QUALIFIED' | 'CLOSED' },
  ) {
    const lead = await this.prisma.contactSalesLead.findUnique({ where: { id } });
    if (!lead) throw new AppError('NOT_FOUND', 'Inquiry not found.', HttpStatus.NOT_FOUND);
    return this.prisma.contactSalesLead.update({
      where: { id },
      data: { ...(body.status ? { status: body.status } : {}) },
    });
  }

  @Post('leads/:id/reply')
  @RequirePermissions('admin:support')
  async replyLead(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { subject?: string; message: string; status?: 'NEW' | 'CONTACTED' | 'QUALIFIED' | 'CLOSED' },
    @Req() req: AuthedRequest,
  ) {
    const lead = await this.prisma.contactSalesLead.findUnique({ where: { id } });
    if (!lead) throw new AppError('NOT_FOUND', 'Inquiry not found.', HttpStatus.NOT_FOUND);
    const message = sanitizePlainText(body?.message ?? '', 6000);
    if (message.length < 3) {
      throw new AppError('VALIDATION_FAILED', 'Reply message is required.', HttpStatus.BAD_REQUEST);
    }
    const subject = sanitizePlainText(body?.subject ?? '', 200) || `Re: Your Database Orbit Inquiry (${lead.company})`;
    const nextStatus = body?.status ?? (lead.status === 'NEW' ? 'CONTACTED' : lead.status);

    const emailResult = await this.emailService.sendInquiryReplyEmail({
      to: lead.email,
      name: lead.name,
      company: lead.company,
      subject,
      replyAuthor: auth.name || 'Database Orbit Team',
      replyBody: message,
      originalMessage: lead.message,
    });

    const updatedLead = await this.prisma.contactSalesLead.update({
      where: { id: lead.id },
      data: { status: nextStatus },
    });

    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.lead.replied',
      resourceType: 'ContactSalesLead',
      resourceId: lead.id,
      metadata: {
        to: lead.email,
        subject,
        replyAuthor: auth.name || auth.email,
        message,
        sent: emailResult.sent,
        messageId: emailResult.messageId,
      },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    // If the inquiring client also has a registered Database Orbit account, deliver an in-app notification too
    const matchedUser = await this.prisma.user.findUnique({
      where: { email: lead.email.toLowerCase().trim() },
      select: { id: true },
    });
    if (matchedUser) {
      await this.notifications
        .create({
          userId: matchedUser.id,
          type: 'support.inquiry_reply',
          title: subject,
          body: message.slice(0, 240),
          metadata: { leadId: lead.id, href: '/dashboard/notifications' },
          sendEmail: false,
        })
        .catch(() => {});
    }

    return { lead: updatedLead, emailResult };
  }

  @Get('announcements')
  @RequirePermissions('admin:read')
  async listAnnouncements() {
    return this.prisma.announcement.findMany({ orderBy: { createdAt: 'desc' } });
  }

  @Post('announcements')
  @RequirePermissions('admin:write')
  async createAnnouncement(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { title: string; body: string; severity?: string; isActive?: boolean },
  ) {
    return this.prisma.announcement.create({
      data: {
        title: sanitizePlainText(body.title, 200),
        body: sanitizePlainText(body.body, 4000),
        severity: body.severity ?? 'info',
        isActive: body.isActive !== false,
        createdById: auth.userId,
      },
    });
  }

  @Delete('announcements/:id')
  @RequirePermissions('admin:write')
  async deleteAnnouncement(@Param('id') id: string) {
    await this.prisma.announcement.delete({ where: { id } });
    return { deleted: true };
  }

  @Get('incidents')
  @RequirePermissions('admin:read')
  async listIncidents() {
    return this.prisma.statusIncident.findMany({ orderBy: { startedAt: 'desc' }, take: 50 });
  }

  @Post('incidents')
  @RequirePermissions('admin:write')
  async createIncident(
    @CurrentAuth() auth: AuthContext,
    @Body()
    body: {
      title: string;
      body: string;
      status?: string;
      impact?: string;
      componentKey?: string;
      isScheduled?: boolean;
    },
  ) {
    return this.prisma.statusIncident.create({
      data: {
        title: sanitizePlainText(body.title, 200),
        body: sanitizePlainText(body.body, 4000),
        status: (body.status as never) ?? 'INVESTIGATING',
        impact: (body.impact as never) ?? 'DEGRADED_PERFORMANCE',
        componentKey: body.componentKey ?? 'api',
        isScheduled: Boolean(body.isScheduled),
        createdById: auth.userId,
        updates: [{ at: new Date().toISOString(), status: body.status ?? 'INVESTIGATING', message: body.body }] as never,
      },
    });
  }

  @Patch('incidents/:id')
  @RequirePermissions('admin:write')
  async updateIncident(@Param('id') id: string, @Body() body: { status?: string; message?: string }) {
    const existing = await this.prisma.statusIncident.findUnique({ where: { id } });
    if (!existing) throw new AppError('NOT_FOUND', 'Incident not found.', HttpStatus.NOT_FOUND);
    const updates = Array.isArray(existing.updates) ? [...(existing.updates as unknown[])] : [];
    if (body.message) {
      updates.push({ at: new Date().toISOString(), status: body.status ?? existing.status, message: body.message });
    }
    return this.prisma.statusIncident.update({
      where: { id },
      data: {
        ...(body.status ? { status: body.status as never } : {}),
        ...(body.status === 'RESOLVED' ? { resolvedAt: new Date() } : {}),
        updates: updates as never,
      },
    });
  }

  @Get('audit-logs')
  @RequirePermissions('admin:read')
  async listAuditLogs(@Query('action') action?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where = action ? { action: { contains: action, mode: 'insensitive' as const } } : {};
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: p.skip, take: p.take }),
      this.prisma.auditLog.count({ where }),
    ]);
    return paginated(rows, buildPaginationMeta(p.page, p.pageSize, total));
  }

  @Get('system-health')
  @RequirePermissions('admin:read')
  async systemHealth() {
    let dbStatus = 'up';
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      dbStatus = 'down';
    }
    const [redis, providers, failedJobs] = await Promise.all([
      this.queue.checkHealth(),
      this.prisma.provider.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.deploymentJob.count({ where: { status: 'FAILED' } }),
    ]);
    return {
      database: dbStatus,
      redis,
      failedJobs,
      providers: providers.map((p) => ({
        code: p.code,
        name: p.name,
        isEnabled: p.isEnabled,
        healthStatus: p.healthStatus,
        lastHealthCheckAt: p.lastHealthCheckAt,
        lastHealthError: p.lastHealthError,
        lastHealthLatencyMs: p.lastHealthLatencyMs,
      })),
      configFlags: this.appConfig.config.flags,
    };
  }

  @Get('settings')
  @RequirePermissions('admin:read')
  async listSettings() {
    return this.prisma.systemSetting.findMany({ orderBy: { key: 'asc' } });
  }

  @Put('settings/:key')
  @RequireRoles(UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:super')
  async upsertSetting(
    @CurrentAuth() auth: AuthContext,
    @Param('key') key: string,
    @Body() body: { value: unknown; description?: string },
    @Req() req: AuthedRequest,
  ) {
    const setting = await this.prisma.systemSetting.upsert({
      where: { key },
      update: { value: body.value as never, description: body.description, updatedById: auth.userId },
      create: { key, value: body.value as never, description: body.description, updatedById: auth.userId },
    });
    await this.audit.log({
      actorId: auth.userId,
      action: 'admin.setting.updated',
      resourceType: 'SystemSetting',
      resourceId: key,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return setting;
  }
}
