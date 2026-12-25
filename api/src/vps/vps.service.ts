import { randomBytes } from 'crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { billingIntervalDurationMs, dunningAction, ledgerKey } from '@cloudbase/billing';
import {
  CONTABO_VPS_REGIONS,
  ContaboApiError,
  CURATED_VPS_OPERATING_SYSTEMS,
  CURATED_VPS_REGIONS,
  VultrApiError,
  mapPlanToContaboProductId,
  mapRegionToContabo,
} from '@cloudbase/providers';
import { sanitizePlainText } from '@cloudbase/security';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AppError } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { BillingService } from '../billing/billing.service';
import { logger } from '../telemetry';

const SUSPENDED_TERMINATE_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

export interface CreateVpsPlanPayload {
  code: string;
  name: string;
  description?: string;
  vultrPlanId: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  bandwidthGb: number;
  allocatedVcpu?: number | null;
  allocatedRamMb?: number | null;
  allocatedDiskGb?: number | null;
  allocatedBandwidthGb?: number | null;
  allocationNote?: string | null;
  monthlyPriceCents: number;
  windowsMonthlyPriceCents?: number | null;
  estimatedCostCents: number;
  estimatedWindowsCostCents?: number | null;
  highlights?: string[];
  isActive?: boolean;
  isPublic?: boolean;
  sortOrder?: number;
}

function buildVpsCustomId(organizationId: string, vpsId: string, nonce: string): string {
  return `cbvps_${organizationId}__${vpsId}__${nonce}`;
}

function parseVpsCustomId(raw: string | null | undefined): { organizationId?: string; vpsId?: string } {
  if (!raw || !raw.startsWith('cbvps_')) return {};
  const parts = raw.slice(6).split('__');
  if (parts.length < 2) return {};
  return { organizationId: parts[0] || undefined, vpsId: parts[1] || undefined };
}

function toSafeHostname(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean && /^[a-z0-9]/.test(clean) ? clean : `srv-${Date.now().toString(36)}`;
}

@Injectable()
export class VpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly emailService: EmailService,
    private readonly billingService: BillingService,
  ) {}

  private serializePlan(plan: {
    code: string;
    name: string;
    description: string | null;
    vcpu: number;
    ramMb: number;
    diskGb: number;
    bandwidthGb: number;
    monthlyPriceCents: number;
    windowsMonthlyPriceCents: number | null;
    highlights: string[];
  }) {
    return {
      code: plan.code,
      name: plan.name,
      description: plan.description,
      vcpu: plan.vcpu,
      ramMb: plan.ramMb,
      diskGb: plan.diskGb,
      bandwidthGb: plan.bandwidthGb,
      monthlyPriceCents: plan.monthlyPriceCents,
      windowsMonthlyPriceCents: plan.windowsMonthlyPriceCents,
      highlights: plan.highlights ?? [],
    };
  }

  private serializeInstance(row: any) {
    return {
      id: row.id,
      organizationId: row.organizationId,
      label: row.label,
      hostname: row.hostname,
      status: row.status,
      statusMessage: row.statusMessage ?? null,
      plan: {
        code: row.plan.code,
        name: row.plan.name,
        vcpu: row.plan.vcpu,
        ramMb: row.plan.ramMb,
        diskGb: row.plan.diskGb,
        bandwidthGb: row.plan.bandwidthGb,
      },
      os: {
        code: row.osCode,
        name: row.osName,
        family: row.osFamily,
      },
      region: {
        code: row.regionCode,
        name: row.regionName,
      },
      mainIp: row.mainIp ?? null,
      adminUsername: row.adminUsername ?? (row.osFamily === 'WINDOWS' ? 'Administrator' : 'root'),
      connectPort: row.connectPort ?? (row.osFamily === 'WINDOWS' ? 3389 : 22),
      priceCents: row.priceCents,
      interval: 'MONTHLY' as const,
      currentPeriodStart: row.currentPeriodStart ? new Date(row.currentPeriodStart).toISOString() : null,
      currentPeriodEnd: row.currentPeriodEnd ? new Date(row.currentPeriodEnd).toISOString() : null,
      autoRenew: Boolean(row.autoRenew),
      cancelAtPeriodEnd: Boolean(row.cancelAtPeriodEnd),
      pastDueSince: row.pastDueSince ? new Date(row.pastDueSince).toISOString() : null,
      suspendedAt: row.suspendedAt ? new Date(row.suspendedAt).toISOString() : null,
      lastChargeError: row.lastChargeError ?? null,
      createdAt: new Date(row.createdAt).toISOString(),
    };
  }

  private serializeAdminInstance(row: any) {
    return {
      ...this.serializeInstance(row),
      organization: {
        id: row.organization.id,
        name: row.organization.name,
      },
      owner: row.organization.owner
        ? { name: row.organization.owner.name ?? null, email: row.organization.owner.email }
        : null,
      vultrInstanceId: row.vultrInstanceId ?? null,
      estimatedCostCents: row.estimatedCostCents ?? 0,
      paidAmountCents: row.paidAmountCents ?? 0,
      provisionAttempts: row.provisionAttempts ?? 0,
    };
  }

  private async notifyAdminsInApp(input: {
    type: string;
    title: string;
    body: string;
    metadata: Record<string, unknown>;
  }) {
    const admins = await this.prisma.user.findMany({
      where: { role: { in: ['SUPER_ADMIN', 'PLATFORM_ADMIN', 'SUPPORT_AGENT'] }, deletedAt: null },
      select: { id: true },
      take: 20,
    });
    await Promise.all(
      admins.map((a) =>
        this.notifications
          .create({
            userId: a.id,
            type: input.type,
            title: input.title,
            body: input.body,
            metadata: input.metadata,
            sendEmail: false,
          })
          .catch(() => {}),
      ),
    );
  }

  /** Returns active upstream VPS provider: Contabo preferred when configured, else Vultr. */
  private get activeProvider(): 'contabo' | 'vultr' | null {
    if (this.appConfig.contabo.isConfigured) return 'contabo';
    if (this.appConfig.vultr.isConfigured) return 'vultr';
    return null;
  }

  private get isUpstreamConfigured(): boolean {
    return this.activeProvider !== null;
  }

  private parseUpstreamRef(rawId: string | null | undefined): { provider: 'contabo' | 'vultr'; id: string } | null {
    if (!rawId) return null;
    if (rawId.startsWith('ctb:')) return { provider: 'contabo', id: rawId.slice(4) };
    return { provider: 'vultr', id: rawId };
  }

  private async stopUpstream(rawId: string | null | undefined) {
    const ref = this.parseUpstreamRef(rawId);
    if (!ref) return;
    if (ref.provider === 'contabo') {
      if (this.appConfig.contabo.isConfigured) await this.appConfig.contabo.stopInstance(ref.id);
    } else if (this.appConfig.vultr.isConfigured) {
      await this.appConfig.vultr.haltInstance(ref.id);
    }
  }

  private async startUpstream(rawId: string | null | undefined) {
    const ref = this.parseUpstreamRef(rawId);
    if (!ref) return;
    if (ref.provider === 'contabo') {
      if (this.appConfig.contabo.isConfigured) await this.appConfig.contabo.startInstance(ref.id);
    } else if (this.appConfig.vultr.isConfigured) {
      await this.appConfig.vultr.startInstance(ref.id);
    }
  }

  private async rebootUpstream(rawId: string | null | undefined) {
    const ref = this.parseUpstreamRef(rawId);
    if (!ref) return;
    if (ref.provider === 'contabo') {
      if (this.appConfig.contabo.isConfigured) await this.appConfig.contabo.restartInstance(ref.id);
    } else if (this.appConfig.vultr.isConfigured) {
      await this.appConfig.vultr.rebootInstance(ref.id);
    }
  }

  private async terminateUpstream(rawId: string | null | undefined) {
    const ref = this.parseUpstreamRef(rawId);
    if (!ref) return;
    if (ref.provider === 'contabo') {
      if (this.appConfig.contabo.isConfigured) await this.appConfig.contabo.cancelInstance(ref.id);
    } else if (this.appConfig.vultr.isConfigured) {
      await this.appConfig.vultr.deleteInstance(ref.id);
    }
  }

  // ───────────────────────── Public Catalog ─────────────────────────

  async getPublicCatalog() {
    const plans = await this.prisma.vpsPlan.findMany({
      where: { isActive: true, isPublic: true },
      orderBy: [{ sortOrder: 'asc' }, { monthlyPriceCents: 'asc' }],
    });
    const regions = this.activeProvider === 'vultr' ? CURATED_VPS_REGIONS : CONTABO_VPS_REGIONS;
    return {
      configured: this.isUpstreamConfigured,
      plans: plans.map((p) => this.serializePlan(p)),
      operatingSystems: CURATED_VPS_OPERATING_SYSTEMS.map((o) => ({
        code: o.code,
        name: o.name,
        family: o.family,
        description: o.description,
      })),
      regions,
    };
  }

  // ───────────────────────── Client Lifecycle ─────────────────────────

  async listOrgInstances(organizationId: string) {
    const rows = await this.prisma.vpsInstance.findMany({
      where: { organizationId },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const synced = await Promise.all(
      rows.map((row) =>
        (row.status === 'PROVISIONING' || row.status === 'REINSTALLING') && row.vultrInstanceId
          ? this.syncTransitioningInstance(row)
          : Promise.resolve(row),
      ),
    );
    return synced.map((r) => this.serializeInstance(r));
  }

  async getOrgInstance(organizationId: string, id: string) {
    const row = await this.prisma.vpsInstance.findFirst({
      where: { id, organizationId },
      include: { plan: true },
    });
    if (!row) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    const synced =
      (row.status === 'PROVISIONING' || row.status === 'REINSTALLING') && row.vultrInstanceId
        ? await this.syncTransitioningInstance(row)
        : row;
    return this.serializeInstance(synced);
  }

  async createDraftOrder(params: {
    organizationId: string;
    actorId: string;
    planCode: string;
    osCode: string;
    region: string;
    label?: string;
    ipAddress?: string;
    requestId?: string;
  }) {
    if (!this.isUpstreamConfigured) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'Cloud VPS deployment is not configured on this platform yet. Please contact support.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const plan = await this.prisma.vpsPlan.findUnique({ where: { code: params.planCode } });
    if (!plan || !plan.isActive) {
      throw new AppError('NOT_FOUND', 'Selected VPS plan was not found or is inactive.', HttpStatus.NOT_FOUND);
    }

    const osDef = CURATED_VPS_OPERATING_SYSTEMS.find((o) => o.code === params.osCode);
    if (!osDef) {
      throw new AppError('VALIDATION_FAILED', `Unsupported operating system "${params.osCode}".`, HttpStatus.BAD_REQUEST);
    }
    if (osDef.family === 'WINDOWS' && (plan.windowsMonthlyPriceCents == null || plan.windowsMonthlyPriceCents <= 0)) {
      throw new AppError(
        'VALIDATION_FAILED',
        `Windows Server is not offered on "${plan.name}".`,
        HttpStatus.BAD_REQUEST,
      );
    }

    const allRegions = [...CONTABO_VPS_REGIONS, ...CURATED_VPS_REGIONS];
    const regionDef = allRegions.find((r) => r.code.toLowerCase() === String(params.region ?? '').trim().toLowerCase());
    if (!regionDef) {
      throw new AppError('VALIDATION_FAILED', `Unsupported region "${params.region}".`, HttpStatus.BAD_REQUEST);
    }

    const priceCents =
      osDef.family === 'WINDOWS' ? plan.windowsMonthlyPriceCents! : plan.monthlyPriceCents;
    const estimatedCostCents =
      osDef.family === 'WINDOWS'
        ? (plan.estimatedWindowsCostCents ?? plan.estimatedCostCents)
        : plan.estimatedCostCents;
    const cleanLabel =
      sanitizePlainText(params.label ?? '', 60) ||
      `${plan.name} (${regionDef.code.toUpperCase()})`;
    const hostname = toSafeHostname(cleanLabel);

    const created = await this.prisma.vpsInstance.create({
      data: {
        organizationId: params.organizationId,
        planId: plan.id,
        createdById: params.actorId,
        label: cleanLabel,
        hostname,
        osCode: osDef.code,
        osName: osDef.name,
        osFamily: osDef.family,
        regionCode: regionDef.code,
        regionName: regionDef.name,
        status: 'PENDING_PAYMENT',
        statusMessage: 'Awaiting USD card payment to start automatic deployment.',
        adminUsername: osDef.family === 'WINDOWS' ? 'Administrator' : 'root',
        connectPort: osDef.family === 'WINDOWS' ? 3389 : 22,
        priceCents,
        estimatedCostCents,
        interval: 'MONTHLY',
        autoRenew: true,
      },
      include: { plan: true },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'vps.order.created',
      resourceType: 'VpsInstance',
      resourceId: created.id,
      metadata: { planCode: plan.code, osCode: osDef.code, region: regionDef.code, priceCents },
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    return {
      ...this.serializeInstance(created),
      amountCents: created.priceCents,
    };
  }

  async deleteDraftOrder(organizationId: string, actorId: string, id: string) {
    const row = await this.prisma.vpsInstance.findFirst({ where: { id, organizationId } });
    if (!row) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    if (row.status !== 'PENDING_PAYMENT') {
      throw new AppError(
        'CONFLICT',
        'Only unpaid draft orders can be discarded. Use Cancel / Terminate for active servers.',
        HttpStatus.CONFLICT,
      );
    }
    await this.prisma.vpsInstance.delete({ where: { id: row.id } });
    await this.audit.log({
      actorId,
      organizationId,
      action: 'vps.draft.deleted',
      resourceType: 'VpsInstance',
      resourceId: row.id,
    });
    return { deleted: true };
  }

  // ───────────────────────── Payments & Provisioning ─────────────────────────

  async createPayPalOrderForVps(params: {
    organizationId: string;
    actorId: string;
    vpsId: string;
    ipAddress?: string;
    requestId?: string;
  }) {
    const vps = await this.prisma.vpsInstance.findFirst({
      where: { id: params.vpsId, organizationId: params.organizationId },
      include: { plan: true },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server order not found.', HttpStatus.NOT_FOUND);
    }
    if (vps.status !== 'PENDING_PAYMENT') {
      throw new AppError('CONFLICT', 'This virtual server order has already been paid.', HttpStatus.CONFLICT);
    }
    if (!this.isUpstreamConfigured) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'Cloud VPS infrastructure is not configured yet.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const customId = buildVpsCustomId(params.organizationId, vps.id, nonce);
    const description = `Database Orbit VPS ${vps.plan.name} (${vps.osName} · Monthly USD)`;

    const order = await this.appConfig.paypal.createOrder({
      amountCents: vps.priceCents,
      description,
      customId,
      vaultForRecurring: true,
    });

    await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: { lastOrderId: order.id },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'vps.paypal.order_created',
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      metadata: { orderId: order.id, amountCents: vps.priceCents },
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    return { orderId: order.id, amountCents: vps.priceCents, currency: 'USD' };
  }

  async capturePayPalOrderForVps(organizationId: string, orderId: string, actorId?: string) {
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

    const parsed = parseVpsCustomId(captured.customId);
    let vps = parsed.vpsId
      ? await this.prisma.vpsInstance.findFirst({
          where: { id: parsed.vpsId, organizationId },
          include: { plan: true },
        })
      : await this.prisma.vpsInstance.findFirst({
          where: { lastOrderId: orderId, organizationId },
          include: { plan: true },
        });

    if (!vps) {
      throw new AppError('FORBIDDEN', 'Payment order does not match any VPS order in this workspace.', HttpStatus.FORBIDDEN);
    }
    if (parsed.organizationId && parsed.organizationId !== organizationId) {
      throw new AppError('FORBIDDEN', 'Order does not belong to the active organization.', HttpStatus.FORBIDDEN);
    }
    if (captured.amountCents < vps.priceCents) {
      throw new AppError('PAYMENT_REQUIRED', 'Captured amount is less than the required server price.', HttpStatus.PAYMENT_REQUIRED);
    }

    // Idempotency guard: if already captured/provisioned, return current state
    if (vps.lastCaptureId === captured.captureId || (vps.status !== 'PENDING_PAYMENT' && vps.vultrInstanceId)) {
      return {
        verified: true,
        orderId: captured.orderId,
        captureId: captured.captureId,
        amountCents: captured.amountCents,
        cardBrand: captured.cardBrand,
        cardLastDigits: captured.cardLastDigits,
        autoChargeReady: Boolean(captured.vaultTokenId),
        autoRenew: vps.autoRenew,
        vps: this.serializeInstance(vps),
      };
    }

    const now = captured.paidAt;
    const periodEnd = new Date(now.getTime() + billingIntervalDurationMs('MONTHLY'));

    const { savedPaymentMethodId } = await this.billingService.recordVerifiedVpsPayment({
      organizationId,
      actorId,
      vpsId: vps.id,
      description: `Database Orbit VPS — ${vps.plan.name} (Monthly)`,
      subtext: `${vps.label} · ${vps.osName} · ${vps.regionName} (${vps.plan.vcpu} vCPU, ${Math.round(vps.plan.ramMb / 1024)} GB RAM, ${vps.plan.diskGb} GB SSD)`,
      orderId: captured.orderId,
      captureId: captured.captureId,
      customId: captured.customId ?? undefined,
      amountCents: captured.amountCents,
      paidAt: now,
      periodStart: now,
      periodEnd,
      card: {
        vaultTokenId: captured.vaultTokenId,
        providerCustomerId: captured.providerCustomerId,
        networkTxId: captured.networkTxId,
        networkTxNetwork: captured.networkTxNetwork,
        networkTxDate: captured.networkTxDate,
        cardholderName: captured.cardholderName,
        brand: captured.cardBrand,
        last4: captured.cardLastDigits,
        expiryMonth: captured.cardExpiryMonth,
        expiryYear: captured.cardExpiryYear,
      },
    });

    vps = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        status: 'PROVISIONING',
        statusMessage: 'Payment verified. Deploying your cloud server now…',
        paidAmountCents: { increment: captured.amountCents },
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        lastAutoChargeAt: now,
        lastChargeError: null,
        paymentRetryCount: 0,
        lastOrderId: captured.orderId,
        lastCaptureId: captured.captureId,
        ...(savedPaymentMethodId ? { paymentMethodId: savedPaymentMethodId } : {}),
      },
      include: { plan: true },
    });

    const provisioned = await this.provisionOnVultr(vps.id);

    return {
      verified: true,
      orderId: captured.orderId,
      captureId: captured.captureId,
      amountCents: captured.amountCents,
      cardBrand: captured.cardBrand,
      cardLastDigits: captured.cardLastDigits,
      autoChargeReady: Boolean(captured.vaultTokenId),
      autoRenew: provisioned.autoRenew,
      vps: this.serializeInstance(provisioned),
    };
  }

  async chargeSavedCardForVps(params: {
    organizationId: string;
    actorId: string;
    vpsId: string;
    paymentMethodId?: string;
  }) {
    const vps = await this.prisma.vpsInstance.findFirst({
      where: { id: params.vpsId, organizationId: params.organizationId },
      include: { plan: true },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server order not found.', HttpStatus.NOT_FOUND);
    }
    if (vps.status !== 'PENDING_PAYMENT') {
      throw new AppError('CONFLICT', 'This virtual server order has already been paid.', HttpStatus.CONFLICT);
    }
    if (!this.isUpstreamConfigured) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'Cloud VPS infrastructure is not configured yet.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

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
        'No saved auto-charge card is available. Enter your card details to complete payment.',
        HttpStatus.CONFLICT,
      );
    }

    const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const customId = buildVpsCustomId(params.organizationId, vps.id, nonce);
    const idempotencyKey = `cb-vps-${vps.id.slice(-10)}-${nonce}`;
    const webUrl = this.appConfig.config.webPublicUrl.replace(/\/$/, '');

    const charged = await this.appConfig.paypal.chargeVaultedPaymentToken({
      vaultTokenId: pm.vaultTokenId,
      amountCents: vps.priceCents,
      description: `Database Orbit VPS ${vps.plan.name} (Monthly USD)`,
      customId,
      idempotencyKey,
      isSubsequentRenewal: true,
      returnUrl: `${webUrl}/dashboard/vps/${encodeURIComponent(vps.id)}?provider=paypal_vps&status=approved`,
      cancelUrl: `${webUrl}/dashboard/vps/${encodeURIComponent(vps.id)}?provider=paypal_vps&status=cancelled`,
      previousNetworkTransaction: pm.networkTxId
        ? { id: pm.networkTxId, network: pm.networkTxNetwork, date: pm.networkTxDate }
        : undefined,
    });

    if (charged.status === 'PAYER_ACTION_REQUIRED') {
      await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: { lastOrderId: charged.orderId },
      });
      if (charged.payerActionUrl) {
        return {
          verified: false,
          requiresAction: true,
          orderId: charged.orderId,
          payerActionUrl: charged.payerActionUrl,
          amountCents: vps.priceCents,
        };
      }
      throw new AppError(
        'PAYMENT_REQUIRED',
        'Your card issuer requires 3D Secure verification. Click "Use New Card" to complete payment.',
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

    const now = charged.paidAt;
    const periodEnd = new Date(now.getTime() + billingIntervalDurationMs('MONTHLY'));

    await this.billingService.recordVerifiedVpsPayment({
      organizationId: params.organizationId,
      actorId: params.actorId,
      vpsId: vps.id,
      description: `Database Orbit VPS — ${vps.plan.name} (Monthly)`,
      subtext: `${vps.label} · ${vps.osName} · ${vps.regionName} (${vps.plan.vcpu} vCPU, ${Math.round(vps.plan.ramMb / 1024)} GB RAM, ${vps.plan.diskGb} GB SSD)`,
      orderId: charged.orderId,
      captureId: charged.captureId,
      customId,
      amountCents: charged.amountCents,
      paidAt: now,
      periodStart: now,
      periodEnd,
    });

    await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        status: 'PROVISIONING',
        statusMessage: 'Payment verified. Deploying your cloud server now…',
        paidAmountCents: { increment: charged.amountCents },
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        lastAutoChargeAt: now,
        lastChargeError: null,
        paymentRetryCount: 0,
        paymentMethodId: pm.id,
        lastOrderId: charged.orderId,
        lastCaptureId: charged.captureId,
      },
    });

    const provisioned = await this.provisionOnVultr(vps.id);

    return {
      verified: true,
      orderId: charged.orderId,
      captureId: charged.captureId,
      amountCents: charged.amountCents,
      cardBrand: pm.brand,
      cardLastDigits: pm.last4,
      autoChargeReady: true,
      autoRenew: provisioned.autoRenew,
      vps: this.serializeInstance(provisioned),
    };
  }

  /**
   * Provisions a paid VpsInstance on Vultr API v2 and encrypts the initial root/Administrator password.
   * Safe to call for initial fulfillment AND admin `retry-provision`.
   */
  async provisionOnVultr(vpsId: string) {
    const vps = await this.prisma.vpsInstance.findUnique({
      where: { id: vpsId },
      include: {
        plan: true,
        organization: { include: { owner: { select: { id: true, name: true, email: true } } } },
      },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    if (vps.vultrInstanceId && (vps.status === 'ACTIVE' || vps.status === 'PROVISIONING')) {
      return vps;
    }

    try {
      let upstreamId: string;
      let resolvedVultrOsId: number | null = vps.vultrOsId;
      let resolvedIp: string | null = vps.mainIp;
      let encryptedPassword: string | null = vps.encryptedPassword;
      let resolvedUsername = vps.adminUsername || (vps.osFamily === 'WINDOWS' ? 'Administrator' : 'root');
      let isReady = false;

      if (this.activeProvider === 'contabo') {
        const { imageId } = await this.appConfig.contabo.resolveImageId(vps.osCode);
        const productId = mapPlanToContaboProductId(vps.plan.vultrPlanId, vps.plan.allocatedVcpu ?? vps.plan.vcpu);
        const remote = await this.appConfig.contabo.createInstance({
          region: mapRegionToContabo(vps.regionCode),
          productId,
          imageId,
          displayName: `do-${vps.id.slice(-8)}-${vps.label}`.slice(0, 64),
          osFamily: vps.osFamily,
        });
        upstreamId = `ctb:${remote.instanceId}`;
        resolvedIp = remote.mainIp ?? vps.mainIp;
        resolvedUsername = remote.defaultUser || (vps.osFamily === 'WINDOWS' ? 'Administrator' : 'root');
        if (remote.generatedPassword) {
          encryptedPassword = this.appConfig.cipher.encryptJson({ password: remote.generatedPassword });
        }
        isReady = remote.status === 'running' && Boolean(remote.mainIp);
      } else {
        const { vultrOsId } = await this.appConfig.vultr.resolveOsId(vps.osCode);
        const remote = await this.appConfig.vultr.createInstance({
          region: vps.regionCode,
          plan: vps.plan.vultrPlanId,
          osId: vultrOsId,
          label: `do-${vps.id.slice(-8)}-${vps.label}`.slice(0, 64),
          hostname: vps.hostname,
        });
        upstreamId = remote.id;
        resolvedVultrOsId = vultrOsId;
        resolvedIp = remote.mainIp ?? vps.mainIp;
        if (remote.defaultPassword) {
          encryptedPassword = this.appConfig.cipher.encryptJson({ password: remote.defaultPassword });
        }
        isReady = remote.status === 'active' && remote.serverStatus === 'ok' && Boolean(remote.mainIp);
      }

      const updated = await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          vultrInstanceId: upstreamId,
          vultrOsId: resolvedVultrOsId,
          mainIp: resolvedIp,
          adminUsername: resolvedUsername,
          encryptedPassword,
          provisionAttempts: { increment: 1 },
          status: isReady ? 'ACTIVE' : 'PROVISIONING',
          statusMessage: isReady
            ? 'Server is active and ready for connections.'
            : vps.osFamily === 'WINDOWS'
              ? 'Installing Windows Server and configuring RDP (typically 5–15 minutes)…'
              : 'Deploying server and assigning dedicated IPv4 (typically 1–5 minutes)…',
        },
        include: { plan: true },
      });

      const clientEmail = vps.organization.billingEmail || vps.organization.owner?.email || 'unknown';
      void this.emailService
        .sendAdminVpsAlertEmail({
          kind: 'ORDER',
          organizationName: vps.organization.name,
          clientEmail,
          vpsId: vps.id,
          label: vps.label,
          planName: vps.plan.name,
          osName: vps.osName,
          regionName: vps.regionName,
          priceCents: vps.priceCents,
        })
        .catch(() => {});

      void this.notifyAdminsInApp({
        type: 'admin.vps.order',
        title: `New VPS deployed: ${vps.plan.name} (${vps.osFamily})`,
        body: `${vps.organization.name} ordered "${vps.label}" in ${vps.regionName} ($${(vps.priceCents / 100).toFixed(2)}/mo).`,
        metadata: { vpsId: vps.id, href: '/admin/vps' },
      }).catch(() => {});

      if (isReady && updated.mainIp) {
        await this.notifyClientServerReady(updated, vps.organization);
      }

      return updated;
    } catch (err) {
      const msg = (err as Error).message || 'Upstream cloud server provisioning failed.';
      logger.error({ vpsId: vps.id, err: msg }, 'Vultr VPS provisioning failed');

      const failed = await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          status: 'FAILED',
          statusMessage: `Automatic deployment encountered an error: ${msg.slice(0, 260)}. Our engineering team has been alerted.`,
          provisionAttempts: { increment: 1 },
        },
        include: { plan: true },
      });

      await this.notifications
        .create({
          organizationId: vps.organizationId,
          userId: vps.createdById ?? vps.organization.owner?.id,
          type: 'vps.provision_failed',
          title: `Server "${vps.label}" deployment needs attention`,
          body: 'Your payment was recorded safely, but server provisioning hit a provider error. Our operations team has been notified to retry immediately.',
          metadata: { vpsId: vps.id, href: `/dashboard/vps/${encodeURIComponent(vps.id)}` },
        })
        .catch(() => {});

      const clientEmail = vps.organization.billingEmail || vps.organization.owner?.email || 'unknown';
      void this.emailService
        .sendAdminVpsAlertEmail({
          kind: 'FAILED',
          organizationName: vps.organization.name,
          clientEmail,
          vpsId: vps.id,
          label: vps.label,
          planName: vps.plan.name,
          osName: vps.osName,
          regionName: vps.regionName,
          priceCents: vps.priceCents,
          errorMessage: msg,
        })
        .catch(() => {});

      void this.notifyAdminsInApp({
        type: 'admin.vps.failed',
        title: `VPS provisioning failed: ${vps.label}`,
        body: `${vps.organization.name} (${vps.plan.name}): ${msg.slice(0, 180)}`,
        metadata: { vpsId: vps.id, href: '/admin/vps' },
      }).catch(() => {});

      return failed;
    }
  }

  private async notifyClientServerReady(
    vps: {
      id: string;
      organizationId: string;
      createdById: string | null;
      label: string;
      osName: string;
      osFamily: 'LINUX' | 'WINDOWS';
      regionName: string;
      mainIp: string | null;
      adminUsername: string | null;
      connectPort: number;
      plan: { name: string };
    },
    org: { name: string; billingEmail?: string | null; owner?: { id: string; email: string } | null },
  ) {
    await this.notifications
      .create({
        organizationId: vps.organizationId,
        userId: vps.createdById ?? org.owner?.id,
        type: 'vps.provisioned',
        title: `Server "${vps.label}" is live`,
        body: `Your ${vps.osName} server is running at ${vps.mainIp ?? 'your dedicated IP'}. Open it in Console to reveal your login password.`,
        metadata: { vpsId: vps.id, mainIp: vps.mainIp, href: `/dashboard/vps/${encodeURIComponent(vps.id)}` },
        sendEmail: false,
      })
      .catch(() => {});

    const recipient = org.billingEmail || org.owner?.email;
    if (recipient && vps.mainIp && !this.appConfig.config.isTest) {
      void this.emailService
        .sendVpsReadyEmail({
          to: recipient,
          organizationName: org.name,
          vpsId: vps.id,
          label: vps.label,
          planName: vps.plan.name,
          osName: vps.osName,
          osFamily: vps.osFamily,
          regionName: vps.regionName,
          mainIp: vps.mainIp,
          username: vps.adminUsername || (vps.osFamily === 'WINDOWS' ? 'Administrator' : 'root'),
          connectPort: vps.connectPort,
        })
        .catch(() => {});
    }
  }

  private async syncTransitioningInstance(row: any) {
    const ref = this.parseUpstreamRef(row.vultrInstanceId);
    if (!ref) return row;
    try {
      const wasProvisioning = row.status === 'PROVISIONING';
      let ready = false;
      let isStopped = false;
      let nextIp: string | null = row.mainIp;
      let nextEncryptedPassword: string | null = row.encryptedPassword;

      if (ref.provider === 'contabo') {
        if (!this.appConfig.contabo.isConfigured) return row;
        const remote = await this.appConfig.contabo.getInstance(ref.id);
        nextIp = remote.mainIp ?? row.mainIp;
        ready = (remote.status === 'running' || remote.status === 'stopped') && Boolean(nextIp);
        isStopped = remote.status === 'stopped';
      } else {
        if (!this.appConfig.vultr.isConfigured) return row;
        const remote = await this.appConfig.vultr.getInstance(ref.id);
        nextIp = remote.mainIp ?? row.mainIp;
        if (remote.defaultPassword && !row.encryptedPassword) {
          nextEncryptedPassword = this.appConfig.cipher.encryptJson({ password: remote.defaultPassword });
        }
        ready = remote.status === 'active' && remote.serverStatus === 'ok' && Boolean(nextIp);
        isStopped = remote.powerStatus === 'stopped';
      }

      if (ready) {
        const nextStatus = isStopped ? 'STOPPED' : 'ACTIVE';
        const updated = await this.prisma.vpsInstance.update({
          where: { id: row.id },
          data: {
            status: nextStatus,
            mainIp: nextIp,
            encryptedPassword: nextEncryptedPassword,
            statusMessage: nextStatus === 'ACTIVE' ? 'Server is active and ready for connections.' : 'Server is powered off.',
          },
          include: {
            plan: true,
            organization: { include: { owner: { select: { id: true, email: true } } } },
          },
        });
        if (wasProvisioning && nextStatus === 'ACTIVE') {
          await this.notifyClientServerReady(updated, updated.organization);
        }
        return updated;
      }

      if (nextIp !== row.mainIp || nextEncryptedPassword !== row.encryptedPassword) {
        return await this.prisma.vpsInstance.update({
          where: { id: row.id },
          data: { mainIp: nextIp, encryptedPassword: nextEncryptedPassword },
          include: { plan: true },
        });
      }
      return row;
    } catch (err) {
      logger.warn({ vpsId: row.id, err: (err as Error).message }, 'Failed syncing VPS instance state');
      return row;
    }
  }

  // ───────────────────────── Credentials & Power Controls ─────────────────────────

  async revealCredentials(organizationId: string, actorId: string, id: string, reqMeta?: { ip?: string; requestId?: string }) {
    const vps = await this.prisma.vpsInstance.findFirst({
      where: { id, organizationId },
      include: { plan: true },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    if (vps.status === 'PENDING_PAYMENT' || vps.status === 'CANCELED') {
      throw new AppError('CONFLICT', 'Credentials are not available for this server state.', HttpStatus.CONFLICT);
    }

    let password: string | null = null;
    if (vps.encryptedPassword) {
      try {
        const decrypted = this.appConfig.cipher.decryptJson<{ password?: string }>(vps.encryptedPassword);
        password = decrypted.password ?? null;
      } catch {
        password = null;
      }
    }

    const username = vps.adminUsername || (vps.osFamily === 'WINDOWS' ? 'Administrator' : 'root');
    const port = vps.connectPort || (vps.osFamily === 'WINDOWS' ? 3389 : 22);
    const protocol: 'SSH' | 'RDP' = vps.osFamily === 'WINDOWS' ? 'RDP' : 'SSH';
    const host = vps.mainIp ?? null;
    const connectCommand = host
      ? protocol === 'RDP'
        ? `${host}:${port}`
        : `ssh ${username}@${host}`
      : 'Assigning IPv4…';

    await this.audit.log({
      actorId,
      organizationId,
      action: 'vps.credentials.revealed',
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      ipAddress: reqMeta?.ip,
      requestId: reqMeta?.requestId,
    });

    return { host, port, username, password, protocol, connectCommand };
  }

  async performClientAction(params: {
    organizationId: string;
    actorId: string;
    id: string;
    action: 'start' | 'stop' | 'reboot' | 'reinstall';
    ipAddress?: string;
    requestId?: string;
  }) {
    const vps = await this.prisma.vpsInstance.findFirst({
      where: { id: params.id, organizationId: params.organizationId },
      include: { plan: true },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    const ref = this.parseUpstreamRef(vps.vultrInstanceId);
    if (!ref || ['PENDING_PAYMENT', 'SUSPENDED', 'CANCELED', 'FAILED'].includes(vps.status)) {
      throw new AppError(
        'CONFLICT',
        `Cannot ${params.action} a server while its status is ${vps.status}.`,
        HttpStatus.CONFLICT,
      );
    }

    let nextStatus = vps.status;
    let statusMessage = vps.statusMessage;
    let encryptedPassword = vps.encryptedPassword;

    if (params.action === 'start') {
      await this.startUpstream(vps.vultrInstanceId);
      nextStatus = 'ACTIVE';
      statusMessage = 'Server started.';
    } else if (params.action === 'stop') {
      await this.stopUpstream(vps.vultrInstanceId);
      nextStatus = 'STOPPED';
      statusMessage = 'Server powered off. Billing continues until canceled.';
    } else if (params.action === 'reboot') {
      await this.rebootUpstream(vps.vultrInstanceId);
      nextStatus = 'ACTIVE';
      statusMessage = 'Reboot signal sent to server.';
    } else if (params.action === 'reinstall') {
      if (ref.provider === 'contabo') {
        const { imageId } = await this.appConfig.contabo.resolveImageId(vps.osCode);
        const reinstalled = await this.appConfig.contabo.reinstallInstance({
          instanceId: ref.id,
          imageId,
          osFamily: vps.osFamily,
        });
        if (reinstalled.generatedPassword) {
          encryptedPassword = this.appConfig.cipher.encryptJson({ password: reinstalled.generatedPassword });
        }
      } else {
        const reinstalled = await this.appConfig.vultr.reinstallInstance(ref.id, vps.hostname);
        if (reinstalled.defaultPassword) {
          encryptedPassword = this.appConfig.cipher.encryptJson({ password: reinstalled.defaultPassword });
        }
      }
      nextStatus = 'REINSTALLING';
      statusMessage = `Reinstalling ${vps.osName}. A fresh root/Administrator password has been generated.`;
    } else {
      throw new AppError('VALIDATION_FAILED', 'Invalid server action.', HttpStatus.BAD_REQUEST);
    }

    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: { status: nextStatus, statusMessage, encryptedPassword },
      include: { plan: true },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: `vps.action.${params.action}`,
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    return this.serializeInstance(updated);
  }

  async updateOrgInstance(params: {
    organizationId: string;
    actorId: string;
    id: string;
    label?: string;
    autoRenew?: boolean;
  }) {
    const vps = await this.prisma.vpsInstance.findFirst({
      where: { id: params.id, organizationId: params.organizationId },
      include: { plan: true },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    const cleanLabel = params.label !== undefined ? sanitizePlainText(params.label, 60) : undefined;
    if (cleanLabel !== undefined && cleanLabel.length < 2) {
      throw new AppError('VALIDATION_FAILED', 'Server label must be at least 2 characters.', HttpStatus.BAD_REQUEST);
    }

    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        ...(cleanLabel !== undefined ? { label: cleanLabel } : {}),
        ...(params.autoRenew !== undefined
          ? { autoRenew: Boolean(params.autoRenew), ...(params.autoRenew ? { cancelAtPeriodEnd: false } : {}) }
          : {}),
      },
      include: { plan: true },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'vps.updated',
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      metadata: { label: cleanLabel, autoRenew: params.autoRenew },
    });

    return this.serializeInstance(updated);
  }

  async cancelOrgInstance(params: {
    organizationId: string;
    actorId: string;
    id: string;
    atPeriodEnd?: boolean;
    ipAddress?: string;
    requestId?: string;
  }) {
    const vps = await this.prisma.vpsInstance.findFirst({
      where: { id: params.id, organizationId: params.organizationId },
      include: { plan: true },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    if (vps.status === 'CANCELED') {
      return this.serializeInstance(vps);
    }

    const atPeriodEnd = params.atPeriodEnd !== false;
    if (atPeriodEnd && vps.status !== 'PENDING_PAYMENT') {
      const updated = await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          cancelAtPeriodEnd: true,
          autoRenew: false,
          statusMessage: 'Scheduled for termination at the end of the current billing period.',
        },
        include: { plan: true },
      });
      await this.audit.log({
        actorId: params.actorId,
        organizationId: params.organizationId,
        action: 'vps.cancel_scheduled',
        resourceType: 'VpsInstance',
        resourceId: vps.id,
        ipAddress: params.ipAddress,
        requestId: params.requestId,
      });
      return this.serializeInstance(updated);
    }

    // Immediate termination — cancel/destroy upstream server immediately to stop wholesale billing
    await this.terminateUpstream(vps.vultrInstanceId);
    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        status: 'CANCELED',
        autoRenew: false,
        cancelAtPeriodEnd: false,
        canceledAt: new Date(),
        encryptedPassword: null,
        statusMessage: 'Server permanently terminated and deleted.',
      },
      include: { plan: true },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'vps.terminated',
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    return this.serializeInstance(updated);
  }

  // ───────────────────────── Automated Monthly Renewals & Dunning ─────────────────────────

  async runVpsRenewalCycle(organizationId?: string): Promise<{
    checked: number;
    renewed: number;
    canceledAtEnd: number;
    suspended: number;
    terminatedUnpaid: number;
    failed: number;
  }> {
    const summary = { checked: 0, renewed: 0, canceledAtEnd: 0, suspended: 0, terminatedUnpaid: 0, failed: 0 };
    const now = new Date();

    // 1. Terminate servers scheduled for cancellation at period end
    const toCancel = await this.prisma.vpsInstance.findMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        status: { in: ['ACTIVE', 'STOPPED'] },
        cancelAtPeriodEnd: true,
        currentPeriodEnd: { lte: now },
      },
      include: { plan: true },
      take: 30,
    });
    for (const vps of toCancel) {
      try {
        await this.terminateUpstream(vps.vultrInstanceId);
        await this.prisma.vpsInstance.update({
          where: { id: vps.id },
          data: {
            status: 'CANCELED',
            canceledAt: now,
            autoRenew: false,
            cancelAtPeriodEnd: false,
            encryptedPassword: null,
            statusMessage: 'Terminated at end of billing period as requested.',
          },
        });
        await this.notifications
          .create({
            organizationId: vps.organizationId,
            userId: vps.createdById ?? undefined,
            type: 'vps.canceled',
            title: `Server "${vps.label}" terminated`,
            body: 'Your scheduled cancellation completed at the end of your billing period.',
            metadata: { vpsId: vps.id, href: `/dashboard/vps/${encodeURIComponent(vps.id)}` },
          })
          .catch(() => {});
        summary.canceledAtEnd += 1;
      } catch (err) {
        logger.warn({ vpsId: vps.id, err: (err as Error).message }, 'Failed terminating scheduled-cancel VPS');
      }
    }

    // 2. Auto-terminate SUSPENDED servers unpaid for > 14 days so owner never bleeds wholesale costs
    const cutoff = new Date(now.getTime() - SUSPENDED_TERMINATE_GRACE_MS);
    const expiredSuspended = await this.prisma.vpsInstance.findMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        status: 'SUSPENDED',
        suspendedAt: { lte: cutoff },
      },
      take: 20,
    });
    for (const vps of expiredSuspended) {
      try {
        await this.terminateUpstream(vps.vultrInstanceId);
        await this.prisma.vpsInstance.update({
          where: { id: vps.id },
          data: {
            status: 'CANCELED',
            canceledAt: now,
            autoRenew: false,
            encryptedPassword: null,
            statusMessage: 'Automatically terminated after 14 days of suspension due to unpaid renewal.',
          },
        });
        await this.notifications
          .create({
            organizationId: vps.organizationId,
            userId: vps.createdById ?? undefined,
            type: 'vps.terminated',
            title: `Server "${vps.label}" permanently terminated`,
            body: 'This server was suspended for 14 days without a valid payment method and has been terminated.',
            metadata: { vpsId: vps.id, href: `/dashboard/vps/${encodeURIComponent(vps.id)}` },
          })
          .catch(() => {});
        summary.terminatedUnpaid += 1;
      } catch (err) {
        logger.warn({ vpsId: vps.id, err: (err as Error).message }, 'Failed auto-terminating unpaid suspended VPS');
      }
    }

    // 3. Auto-renew ACTIVE/STOPPED VPS instances due within 60 seconds
    if (!this.appConfig.paypal.isConfigured) return summary;

    const dueList = await this.prisma.vpsInstance.findMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        status: { in: ['ACTIVE', 'STOPPED'] },
        autoRenew: true,
        cancelAtPeriodEnd: false,
        currentPeriodEnd: { lte: new Date(now.getTime() + 60_000) },
      },
      include: {
        plan: true,
        paymentMethod: true,
        organization: {
          include: {
            paymentMethods: {
              where: { status: 'ACTIVE', autoChargeReady: true, vaultTokenId: { not: null } },
              orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
              take: 1,
            },
          },
        },
      },
      take: 30,
    });

    summary.checked = dueList.length;

    for (const vps of dueList) {
      if (!vps.organization.autoPayEnabled) continue;

      const pm =
        (vps.paymentMethod?.status === 'ACTIVE' && vps.paymentMethod.vaultTokenId ? vps.paymentMethod : null) ??
        vps.organization.paymentMethods[0] ??
        null;

      const cycleAnchor = (vps.currentPeriodEnd ?? now).toISOString().slice(0, 16);
      const cycleKey = `cb-vps-auto-${vps.id.slice(-10)}-${cycleAnchor.replace(/[^0-9A-Za-z]/g, '')}`.slice(0, 96);
      const ledgerIdempotency = ledgerKey('vps-auto-renew', cycleKey);

      const alreadyCharged = await this.prisma.billingLedgerEntry.findUnique({
        where: { idempotencyKey: ledgerIdempotency },
      });
      if (alreadyCharged) continue;

      try {
        if (!pm?.vaultTokenId) {
          throw new Error('No saved payment card available for monthly VPS renewal.');
        }
        const customId = buildVpsCustomId(vps.organizationId, vps.id, `ren${Date.now().toString(36)}`);
        const charged = await this.appConfig.paypal.chargeVaultedPaymentToken({
          vaultTokenId: pm.vaultTokenId,
          amountCents: vps.priceCents,
          description: `Database Orbit VPS ${vps.plan.name} Renewal (Monthly USD)`,
          customId,
          idempotencyKey: cycleKey,
          isSubsequentRenewal: true,
          previousNetworkTransaction: pm.networkTxId
            ? { id: pm.networkTxId, network: pm.networkTxNetwork, date: pm.networkTxDate }
            : undefined,
        });

        if (charged.status !== 'COMPLETED') {
          throw new Error(`Monthly VPS card charge returned status ${charged.status}`);
        }

        const nextEnd = new Date(now.getTime() + billingIntervalDurationMs('MONTHLY'));
        await this.billingService.recordVerifiedVpsPayment({
          organizationId: vps.organizationId,
          vpsId: vps.id,
          description: `Database Orbit VPS — ${vps.plan.name} Renewal (Monthly)`,
          subtext: `${vps.label} · ${vps.osName} · ${vps.regionName}`,
          orderId: charged.orderId,
          captureId: charged.captureId,
          customId,
          amountCents: charged.amountCents,
          paidAt: charged.paidAt,
          periodStart: now,
          periodEnd: nextEnd,
          ledgerIdempotencyKey: ledgerIdempotency,
        });

        await this.prisma.vpsInstance.update({
          where: { id: vps.id },
          data: {
            paidAmountCents: { increment: charged.amountCents },
            currentPeriodStart: now,
            currentPeriodEnd: nextEnd,
            lastAutoChargeAt: charged.paidAt,
            lastChargeError: null,
            pastDueSince: null,
            paymentRetryCount: 0,
            paymentMethodId: pm.id,
          },
        });

        await this.notifications
          .create({
            organizationId: vps.organizationId,
            userId: vps.createdById ?? undefined,
            type: 'vps.renewed',
            title: `Server "${vps.label}" renewed`,
            body: `Monthly renewal ($${(charged.amountCents / 100).toFixed(2)} USD) succeeded on card ending in ${pm.last4}.`,
            metadata: { vpsId: vps.id, href: `/dashboard/vps/${encodeURIComponent(vps.id)}` },
            sendEmail: false,
          })
          .catch(() => {});

        summary.renewed += 1;
      } catch (err) {
        const reason = (err as Error).message || 'Automatic monthly VPS renewal failed';
        const attempts = vps.paymentRetryCount + 1;
        const action = dunningAction(attempts);

        await this.prisma.payment.create({
          data: {
            organizationId: vps.organizationId,
            paymentProvider: 'PAYPAL',
            amountCents: vps.priceCents,
            currency: 'USD',
            status: 'FAILED',
            failureCode: 'vps_auto_charge_failed',
            failureMessage: reason.slice(0, 240),
          },
        });

        if (action === 'SUSPEND') {
          await this.stopUpstream(vps.vultrInstanceId).catch(() => {});
          await this.prisma.vpsInstance.update({
            where: { id: vps.id },
            data: {
              status: 'SUSPENDED',
              suspendedAt: vps.suspendedAt ?? now,
              pastDueSince: vps.pastDueSince ?? now,
              paymentRetryCount: attempts,
              lastChargeError: reason.slice(0, 240),
              statusMessage: 'Suspended due to failed renewal payment. Update your card in Payment Settings to restore.',
            },
          });
          await this.notifications
            .create({
              organizationId: vps.organizationId,
              userId: vps.createdById ?? undefined,
              type: 'vps.suspended',
              title: `Server "${vps.label}" suspended — payment required`,
              body: 'Renewal failed multiple times, so your server has been powered off. Update your card in Payment Settings within 14 days to avoid permanent termination.',
              metadata: { vpsId: vps.id, href: `/dashboard/vps/${encodeURIComponent(vps.id)}` },
            })
            .catch(() => {});
          summary.suspended += 1;
        } else {
          await this.prisma.vpsInstance.update({
            where: { id: vps.id },
            data: {
              pastDueSince: vps.pastDueSince ?? now,
              paymentRetryCount: attempts,
              lastChargeError: reason.slice(0, 240),
            },
          });
          await this.notifications
            .create({
              organizationId: vps.organizationId,
              userId: vps.createdById ?? undefined,
              type: 'vps.payment_failed',
              title: `Renewal payment failed for "${vps.label}"`,
              body: `Could not process monthly VPS renewal ($${(vps.priceCents / 100).toFixed(2)} USD). Please update your default card in Payment Settings.`,
              metadata: { vpsId: vps.id, attempts, href: '/dashboard/payment-settings' },
            })
            .catch(() => {});
          summary.failed += 1;
        }
      }
    }

    return summary;
  }

  // ───────────────────────── Admin Operations & Plans CRUD ─────────────────────────

  async testVultrConnection() {
    const checkedAt = new Date().toISOString();
    if (this.appConfig.contabo.isConfigured) {
      try {
        const info = await this.appConfig.contabo.testConnection();
        return {
          configured: true,
          status: 'HEALTHY' as const,
          balanceCents: null,
          pendingChargesCents: null,
          accountName: `Contabo API (${info.accountName} · ${info.totalInstances} active node${info.totalInstances === 1 ? '' : 's'})`,
          error: null,
          checkedAt,
        };
      } catch (err) {
        return {
          configured: true,
          status: 'ERROR' as const,
          balanceCents: null,
          pendingChargesCents: null,
          accountName: 'Contabo API',
          error: err instanceof ContaboApiError ? err.message : (err as Error).message,
          checkedAt,
        };
      }
    }

    if (!this.appConfig.vultr.isConfigured) {
      return {
        configured: false,
        status: 'UNCONFIGURED' as const,
        balanceCents: null,
        pendingChargesCents: null,
        accountName: null,
        error: 'Set CONTABO_CLIENT_ID, CONTABO_CLIENT_SECRET, CONTABO_API_USER, and CONTABO_API_PASSWORD (or VULTR_API_KEY) in Render Environment.',
        checkedAt,
      };
    }
    try {
      const account = await this.appConfig.vultr.getAccount();
      return {
        configured: true,
        status: 'HEALTHY' as const,
        balanceCents: account.balanceCents,
        pendingChargesCents: account.pendingChargesCents,
        accountName: `Vultr (${account.accountName || account.email || 'Connected'})`,
        error: null,
        checkedAt,
      };
    } catch (err) {
      return {
        configured: true,
        status: 'ERROR' as const,
        balanceCents: null,
        pendingChargesCents: null,
        accountName: 'Vultr API',
        error: err instanceof VultrApiError ? err.message : (err as Error).message,
        checkedAt,
      };
    }
  }

  async getAdminOverview() {
    const [vultr, allInstances] = await Promise.all([
      this.testVultrConnection(),
      this.prisma.vpsInstance.findMany({
        select: { status: true, priceCents: true, estimatedCostCents: true },
      }),
    ]);

    const counts = {
      active: 0,
      provisioning: 0,
      stopped: 0,
      suspended: 0,
      failed: 0,
      pendingPayment: 0,
    };
    let monthlyRecurringCents = 0;
    let estimatedMonthlyCostCents = 0;

    for (const inst of allInstances) {
      if (inst.status === 'ACTIVE') counts.active += 1;
      else if (inst.status === 'PROVISIONING' || inst.status === 'REINSTALLING') counts.provisioning += 1;
      else if (inst.status === 'STOPPED') counts.stopped += 1;
      else if (inst.status === 'SUSPENDED') counts.suspended += 1;
      else if (inst.status === 'FAILED') counts.failed += 1;
      else if (inst.status === 'PENDING_PAYMENT') counts.pendingPayment += 1;

      if (inst.status === 'ACTIVE' || inst.status === 'STOPPED' || inst.status === 'PROVISIONING' || inst.status === 'REINSTALLING') {
        monthlyRecurringCents += inst.priceCents;
        estimatedMonthlyCostCents += inst.estimatedCostCents;
      }
    }

    return { vultr, counts, monthlyRecurringCents, estimatedMonthlyCostCents };
  }

  async listAdminInstances(status?: string) {
    const rows = await this.prisma.vpsInstance.findMany({
      where: status ? { status: status as never } : {},
      include: {
        plan: true,
        organization: {
          select: { id: true, name: true, owner: { select: { name: true, email: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map((r) => this.serializeAdminInstance(r));
  }

  async performAdminAction(params: {
    actorId: string;
    id: string;
    action: 'start' | 'stop' | 'reboot' | 'suspend' | 'resume' | 'terminate' | 'retry-provision';
    ipAddress?: string;
    requestId?: string;
  }) {
    const vps = await this.prisma.vpsInstance.findUnique({
      where: { id: params.id },
      include: {
        plan: true,
        organization: { select: { id: true, name: true, owner: { select: { name: true, email: true } } } },
      },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }

    if (params.action === 'retry-provision') {
      if (vps.status !== 'FAILED' && vps.status !== 'PROVISIONING') {
        throw new AppError('CONFLICT', 'Retry is only available for FAILED or stuck PROVISIONING orders.', HttpStatus.CONFLICT);
      }
      await this.provisionOnVultr(vps.id);
    } else if (params.action === 'terminate') {
      await this.terminateUpstream(vps.vultrInstanceId);
      await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          status: 'CANCELED',
          canceledAt: new Date(),
          autoRenew: false,
          cancelAtPeriodEnd: false,
          encryptedPassword: null,
          statusMessage: 'Terminated by platform administrator.',
        },
      });
    } else if (params.action === 'suspend') {
      await this.stopUpstream(vps.vultrInstanceId).catch(() => {});
      await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          status: 'SUSPENDED',
          suspendedAt: new Date(),
          statusMessage: 'Suspended by platform administrator.',
        },
      });
    } else if (params.action === 'resume') {
      await this.startUpstream(vps.vultrInstanceId);
      await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          status: 'ACTIVE',
          suspendedAt: null,
          pastDueSince: null,
          paymentRetryCount: 0,
          lastChargeError: null,
          statusMessage: 'Resumed and running.',
        },
      });
    } else if (params.action === 'start' || params.action === 'stop' || params.action === 'reboot') {
      if (!vps.vultrInstanceId) {
        throw new AppError('CONFLICT', 'No upstream server instance is attached yet.', HttpStatus.CONFLICT);
      }
      if (params.action === 'start') {
        await this.startUpstream(vps.vultrInstanceId);
        await this.prisma.vpsInstance.update({ where: { id: vps.id }, data: { status: 'ACTIVE', statusMessage: 'Started by administrator.' } });
      } else if (params.action === 'stop') {
        await this.stopUpstream(vps.vultrInstanceId);
        await this.prisma.vpsInstance.update({ where: { id: vps.id }, data: { status: 'STOPPED', statusMessage: 'Powered off by administrator.' } });
      } else {
        await this.rebootUpstream(vps.vultrInstanceId);
        await this.prisma.vpsInstance.update({ where: { id: vps.id }, data: { statusMessage: 'Reboot initiated by administrator.' } });
      }
    } else {
      throw new AppError('VALIDATION_FAILED', `Unsupported admin action "${params.action}".`, HttpStatus.BAD_REQUEST);
    }

    await this.audit.log({
      actorId: params.actorId,
      organizationId: vps.organizationId,
      action: `admin.vps.${params.action}`,
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    const refreshed = await this.prisma.vpsInstance.findUnique({
      where: { id: vps.id },
      include: {
        plan: true,
        organization: { select: { id: true, name: true, owner: { select: { name: true, email: true } } } },
      },
    });
    return this.serializeAdminInstance(refreshed!);
  }

  private serializeAdminPlan(
    p: {
      id: string;
      code: string;
      name: string;
      description: string | null;
      vultrPlanId: string;
      vcpu: number;
      ramMb: number;
      diskGb: number;
      bandwidthGb: number;
      allocatedVcpu: number | null;
      allocatedRamMb: number | null;
      allocatedDiskGb: number | null;
      allocatedBandwidthGb: number | null;
      allocationNote: string | null;
      monthlyPriceCents: number;
      windowsMonthlyPriceCents: number | null;
      estimatedCostCents: number;
      estimatedWindowsCostCents: number | null;
      highlights: string[];
      isActive: boolean;
      isPublic: boolean;
      sortOrder: number;
    },
    liveInstanceCount: number,
  ) {
    return {
      ...this.serializePlan(p),
      id: p.id,
      vultrPlanId: p.vultrPlanId,
      contaboProductId: mapPlanToContaboProductId(p.vultrPlanId, p.allocatedVcpu ?? p.vcpu),
      allocatedVcpu: p.allocatedVcpu,
      allocatedRamMb: p.allocatedRamMb,
      allocatedDiskGb: p.allocatedDiskGb,
      allocatedBandwidthGb: p.allocatedBandwidthGb,
      allocationNote: p.allocationNote,
      estimatedCostCents: p.estimatedCostCents,
      estimatedWindowsCostCents: p.estimatedWindowsCostCents,
      isActive: p.isActive,
      isPublic: p.isPublic,
      sortOrder: p.sortOrder,
      liveInstanceCount,
    };
  }

  async listAdminPlans() {
    const [plans, liveCounts] = await Promise.all([
      this.prisma.vpsPlan.findMany({ orderBy: [{ sortOrder: 'asc' }, { monthlyPriceCents: 'asc' }] }),
      this.prisma.vpsInstance.groupBy({
        by: ['planId'],
        where: { status: { notIn: ['CANCELED', 'PENDING_PAYMENT'] } },
        _count: { _all: true },
      }),
    ]);
    const countMap = new Map(liveCounts.map((c) => [c.planId, c._count._all]));
    return plans.map((p) => this.serializeAdminPlan(p, countMap.get(p.id) ?? 0));
  }

  async createAdminPlan(actorId: string, body: CreateVpsPlanPayload, reqMeta?: { ip?: string; requestId?: string }) {
    const code = String(body?.code ?? '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(code)) {
      throw new AppError('VALIDATION_FAILED', 'Plan code must be 2–31 lowercase letters, numbers, or hyphens.', HttpStatus.BAD_REQUEST);
    }
    const name = sanitizePlainText(body?.name ?? '', 60);
    if (name.length < 2) {
      throw new AppError('VALIDATION_FAILED', 'Plan name must be at least 2 characters.', HttpStatus.BAD_REQUEST);
    }
    const vultrPlanId = sanitizePlainText(body?.vultrPlanId ?? '', 60);
    if (!vultrPlanId) {
      throw new AppError('VALIDATION_FAILED', 'Upstream provider plan ID (e.g. V153–V158) is required.', HttpStatus.BAD_REQUEST);
    }
    const existing = await this.prisma.vpsPlan.findUnique({ where: { code } });
    if (existing) {
      throw new AppError('CONFLICT', `A VPS plan with code "${code}" already exists.`, HttpStatus.CONFLICT);
    }

    const parseOptionalPositiveInt = (val: unknown, min: number): number | null => {
      if (val === undefined || val === null || val === '') return null;
      const n = Math.round(Number(val));
      return Number.isFinite(n) && n >= min ? n : null;
    };

    const created = await this.prisma.vpsPlan.create({
      data: {
        code,
        name,
        description: body.description ? sanitizePlainText(body.description, 400) : null,
        vultrPlanId,
        vcpu: Math.max(1, Math.round(Number(body.vcpu) || 1)),
        ramMb: Math.max(512, Math.round(Number(body.ramMb) || 1024)),
        diskGb: Math.max(10, Math.round(Number(body.diskGb) || 25)),
        bandwidthGb: Math.max(10, Math.round(Number(body.bandwidthGb) || 200)),
        allocatedVcpu: parseOptionalPositiveInt(body.allocatedVcpu, 1),
        allocatedRamMb: parseOptionalPositiveInt(body.allocatedRamMb, 512),
        allocatedDiskGb: parseOptionalPositiveInt(body.allocatedDiskGb, 10),
        allocatedBandwidthGb: parseOptionalPositiveInt(body.allocatedBandwidthGb, 10),
        allocationNote: body.allocationNote ? sanitizePlainText(body.allocationNote, 300) : null,
        monthlyPriceCents: Math.max(100, Math.round(Number(body.monthlyPriceCents) || 800)),
        windowsMonthlyPriceCents:
          body.windowsMonthlyPriceCents != null && Number(body.windowsMonthlyPriceCents) > 0
            ? Math.round(Number(body.windowsMonthlyPriceCents))
            : null,
        estimatedCostCents: Math.max(0, Math.round(Number(body.estimatedCostCents) || 0)),
        estimatedWindowsCostCents:
          body.estimatedWindowsCostCents != null && Number(body.estimatedWindowsCostCents) >= 0
            ? Math.round(Number(body.estimatedWindowsCostCents))
            : null,
        highlights: Array.isArray(body.highlights)
          ? body.highlights.map((h) => sanitizePlainText(String(h), 160)).filter(Boolean)
          : [],
        isActive: body.isActive !== false,
        isPublic: body.isPublic !== false,
        sortOrder: Math.round(Number(body.sortOrder) || 0),
      },
    });

    const deletedSetting = await this.prisma.systemSetting.findUnique({ where: { key: 'vps.deletedPlanCodes' } });
    if (Array.isArray(deletedSetting?.value) && (deletedSetting!.value as unknown[]).includes(created.code)) {
      const next = (deletedSetting!.value as unknown[]).map(String).filter((c) => c !== created.code);
      await this.prisma.systemSetting.update({
        where: { key: 'vps.deletedPlanCodes' },
        data: { value: next as never, updatedById: actorId },
      });
    }

    await this.audit.log({
      actorId,
      action: 'admin.vps_plan.created',
      resourceType: 'VpsPlan',
      resourceId: created.code,
      metadata: { name: created.name, monthlyPriceCents: created.monthlyPriceCents, vultrPlanId: created.vultrPlanId },
      ipAddress: reqMeta?.ip,
      requestId: reqMeta?.requestId,
    });

    return this.serializeAdminPlan(created, 0);
  }

  async updateAdminPlan(
    actorId: string,
    code: string,
    body: Partial<CreateVpsPlanPayload>,
    reqMeta?: { ip?: string; requestId?: string },
  ) {
    const plan = await this.prisma.vpsPlan.findUnique({ where: { code } });
    if (!plan) {
      throw new AppError('NOT_FOUND', 'VPS plan not found.', HttpStatus.NOT_FOUND);
    }
    const parseOptionalPositiveInt = (val: unknown, min: number): number | null => {
      if (val === null || val === '') return null;
      const n = Math.round(Number(val));
      return Number.isFinite(n) && n >= min ? n : null;
    };
    const updated = await this.prisma.vpsPlan.update({
      where: { code },
      data: {
        ...(body.name !== undefined ? { name: sanitizePlainText(body.name, 60) } : {}),
        ...(body.description !== undefined ? { description: body.description ? sanitizePlainText(body.description, 400) : null } : {}),
        ...(body.vultrPlanId !== undefined ? { vultrPlanId: sanitizePlainText(body.vultrPlanId, 60) } : {}),
        ...(body.vcpu !== undefined ? { vcpu: Math.max(1, Math.round(Number(body.vcpu))) } : {}),
        ...(body.ramMb !== undefined ? { ramMb: Math.max(512, Math.round(Number(body.ramMb))) } : {}),
        ...(body.diskGb !== undefined ? { diskGb: Math.max(10, Math.round(Number(body.diskGb))) } : {}),
        ...(body.bandwidthGb !== undefined ? { bandwidthGb: Math.max(10, Math.round(Number(body.bandwidthGb))) } : {}),
        ...(body.allocatedVcpu !== undefined ? { allocatedVcpu: parseOptionalPositiveInt(body.allocatedVcpu, 1) } : {}),
        ...(body.allocatedRamMb !== undefined ? { allocatedRamMb: parseOptionalPositiveInt(body.allocatedRamMb, 512) } : {}),
        ...(body.allocatedDiskGb !== undefined ? { allocatedDiskGb: parseOptionalPositiveInt(body.allocatedDiskGb, 10) } : {}),
        ...(body.allocatedBandwidthGb !== undefined ? { allocatedBandwidthGb: parseOptionalPositiveInt(body.allocatedBandwidthGb, 10) } : {}),
        ...(body.allocationNote !== undefined
          ? { allocationNote: body.allocationNote ? sanitizePlainText(body.allocationNote, 300) : null }
          : {}),
        ...(body.monthlyPriceCents !== undefined ? { monthlyPriceCents: Math.max(100, Math.round(Number(body.monthlyPriceCents))) } : {}),
        ...(body.windowsMonthlyPriceCents !== undefined
          ? {
              windowsMonthlyPriceCents:
                body.windowsMonthlyPriceCents != null && Number(body.windowsMonthlyPriceCents) > 0
                  ? Math.round(Number(body.windowsMonthlyPriceCents))
                  : null,
            }
          : {}),
        ...(body.estimatedCostCents !== undefined ? { estimatedCostCents: Math.max(0, Math.round(Number(body.estimatedCostCents))) } : {}),
        ...(body.estimatedWindowsCostCents !== undefined
          ? {
              estimatedWindowsCostCents:
                body.estimatedWindowsCostCents != null && Number(body.estimatedWindowsCostCents) >= 0
                  ? Math.round(Number(body.estimatedWindowsCostCents))
                  : null,
            }
          : {}),
        ...(body.highlights !== undefined
          ? { highlights: body.highlights.map((h) => sanitizePlainText(String(h), 160)).filter(Boolean) }
          : {}),
        ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
        ...(body.isPublic !== undefined ? { isPublic: Boolean(body.isPublic) } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: Math.round(Number(body.sortOrder)) } : {}),
      },
    });

    const liveInstanceCount = await this.prisma.vpsInstance.count({
      where: { planId: updated.id, status: { notIn: ['CANCELED', 'PENDING_PAYMENT'] } },
    });

    await this.audit.log({
      actorId,
      action: 'admin.vps_plan.updated',
      resourceType: 'VpsPlan',
      resourceId: code,
      metadata: { fields: Object.keys(body) },
      ipAddress: reqMeta?.ip,
      requestId: reqMeta?.requestId,
    });

    return this.serializeAdminPlan(updated, liveInstanceCount);
  }

  async deleteAdminPlan(actorId: string, code: string, reqMeta?: { ip?: string; requestId?: string }) {
    const plan = await this.prisma.vpsPlan.findUnique({ where: { code } });
    if (!plan) {
      throw new AppError('NOT_FOUND', 'VPS plan not found.', HttpStatus.NOT_FOUND);
    }

    const liveCount = await this.prisma.vpsInstance.count({
      where: { planId: plan.id, status: { notIn: ['CANCELED', 'PENDING_PAYMENT'] } },
    });
    if (liveCount > 0) {
      throw new AppError(
        'CONFLICT',
        `Cannot delete "${plan.name}" while ${liveCount} live server(s) use it. Disable the plan instead to hide it from new orders.`,
        HttpStatus.CONFLICT,
      );
    }

    // Remove unpaid drafts and move historical terminated records to another plan if present
    await this.prisma.vpsInstance.deleteMany({ where: { planId: plan.id, status: 'PENDING_PAYMENT' } });
    const historicalCount = await this.prisma.vpsInstance.count({ where: { planId: plan.id } });
    if (historicalCount > 0) {
      const fallback = await this.prisma.vpsPlan.findFirst({ where: { id: { not: plan.id } } });
      if (!fallback) {
        throw new AppError(
          'CONFLICT',
          `Cannot delete "${plan.name}" because it is the last remaining plan referenced by historical server records.`,
          HttpStatus.CONFLICT,
        );
      }
      await this.prisma.vpsInstance.updateMany({ where: { planId: plan.id }, data: { planId: fallback.id } });
    }

    await this.prisma.vpsPlan.delete({ where: { id: plan.id } });

    const deletedSetting = await this.prisma.systemSetting.findUnique({ where: { key: 'vps.deletedPlanCodes' } });
    const existingDeleted = Array.isArray(deletedSetting?.value)
      ? (deletedSetting!.value as unknown[]).map(String)
      : [];
    const nextDeleted = Array.from(new Set([...existingDeleted, plan.code]));
    await this.prisma.systemSetting.upsert({
      where: { key: 'vps.deletedPlanCodes' },
      update: { value: nextDeleted as never, updatedById: actorId },
      create: {
        key: 'vps.deletedPlanCodes',
        value: nextDeleted as never,
        description: 'VPS plan codes explicitly deleted by an administrator.',
        updatedById: actorId,
      },
    });

    await this.audit.log({
      actorId,
      action: 'admin.vps_plan.deleted',
      resourceType: 'VpsPlan',
      resourceId: plan.code,
      metadata: { name: plan.name },
      ipAddress: reqMeta?.ip,
      requestId: reqMeta?.requestId,
    });

    return { deleted: true };
  }
}
