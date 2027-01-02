import { randomBytes } from 'crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { billingIntervalDurationMs, dunningAction, ledgerKey } from '@cloudbase/billing';
import {
  CONTABO_VPS_REGIONS,
  type ContaboRemoteInstance,
  ContaboApiError,
  CURATED_VPS_OPERATING_SYSTEMS,
  mapPlanToContaboProductId,
  mapRegionToContabo,
  resolveCatalogRegionFromContabo,
  validateVpsRootPassword,
  validateVpsUsername,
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
const REMOTE_LIST_SYNC_TTL_MS = 12_000;
export const VPS_BACKUP_ADDON_PRICE_CENTS = 100; // $1.00 USD / month per Cloud VPS

export interface CreateVpsPlanPayload {
  code: string;
  name: string;
  description?: string;
  contaboProductId: string;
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

function buildVpsBackupCustomId(organizationId: string, vpsId: string, nonce: string): string {
  return `cbvpsbk_${organizationId}__${vpsId}__${nonce}`;
}

function parseVpsBackupCustomId(raw: string | null | undefined): { organizationId?: string; vpsId?: string } {
  if (!raw || !raw.startsWith('cbvpsbk_')) return {};
  const parts = raw.slice(8).split('__');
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

/** Scrubs upstream vendor names from any message shown to customers so the platform remains 100% white-label. */
function sanitizeClientFacingError(raw: string): string {
  return raw
    .replace(/\b(contabo|vultr|cntb)\b/gi, 'cloud infrastructure')
    .replace(/https?:\/\/[^\s]*contabo[^\s]*/gi, 'cloud infrastructure')
    .trim();
}

@Injectable()
export class VpsService {
  private remoteListCache: { fetchedAt: number; byId: Map<string, ContaboRemoteInstance> } | null = null;
  private remoteListInFlight: Promise<Map<string, ContaboRemoteInstance>> | null = null;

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

  private getInitialOrderChargeCents(vps: {
    priceCents: number;
    interval: string;
    backupEnabled: boolean;
    backupPriceCents: number;
  }): { totalCents: number; backupChargeCents: number } {
    const backupMonthly = vps.backupPriceCents || VPS_BACKUP_ADDON_PRICE_CENTS;
    const backupChargeCents = vps.backupEnabled
      ? vps.interval === 'ANNUAL'
        ? backupMonthly * 12
        : backupMonthly
      : 0;
    return { totalCents: vps.priceCents + backupChargeCents, backupChargeCents };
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
      adminUsername: row.adminUsername ?? 'administrator',
      connectPort: row.connectPort ?? (row.osFamily === 'WINDOWS' ? 3389 : 22),
      priceCents: row.priceCents,
      monthlyPriceCents: row.interval === 'ANNUAL' ? Math.round(row.priceCents / 12) : row.priceCents,
      interval: row.interval === 'ANNUAL' ? ('ANNUAL' as const) : ('MONTHLY' as const),
      currentPeriodStart: row.currentPeriodStart ? new Date(row.currentPeriodStart).toISOString() : null,
      currentPeriodEnd: row.currentPeriodEnd ? new Date(row.currentPeriodEnd).toISOString() : null,
      autoRenew: Boolean(row.autoRenew),
      cancelAtPeriodEnd: Boolean(row.cancelAtPeriodEnd),
      pastDueSince: row.pastDueSince ? new Date(row.pastDueSince).toISOString() : null,
      suspendedAt: row.suspendedAt ? new Date(row.suspendedAt).toISOString() : null,
      lastChargeError: row.lastChargeError ?? null,
      trial: {
        active: Boolean(row.isTrial),
        startedAt: row.trialStartedAt ? new Date(row.trialStartedAt).toISOString() : null,
        endsAt: row.trialEndsAt ? new Date(row.trialEndsAt).toISOString() : null,
      },
      backup: {
        enabled: Boolean(row.backupEnabled),
        priceCents: row.backupPriceCents ?? VPS_BACKUP_ADDON_PRICE_CENTS,
        periodStart: row.backupPeriodStart ? new Date(row.backupPeriodStart).toISOString() : null,
        periodEnd: row.backupPeriodEnd ? new Date(row.backupPeriodEnd).toISOString() : null,
        autoRenew: Boolean(row.backupAutoRenew),
        cancelAtPeriodEnd: Boolean(row.backupCancelAtPeriodEnd),
        purchasedAt: row.backupPurchasedAt ? new Date(row.backupPurchasedAt).toISOString() : null,
        lastChargeError: row.backupLastChargeError ?? null,
      },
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
      contaboInstanceId: row.contaboInstanceId ?? null,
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

  private get isUpstreamConfigured(): boolean {
    return this.appConfig.contabo.isConfigured;
  }

  private parseContaboInstanceId(rawId: string | null | undefined): string | null {
    if (!rawId) return null;
    return rawId.startsWith('ctb:') ? rawId.slice(4) : rawId;
  }

  private async stopUpstream(rawId: string | null | undefined) {
    const id = this.parseContaboInstanceId(rawId);
    if (!id || !this.appConfig.contabo.isConfigured) return;
    await this.appConfig.contabo.stopInstance(id);
  }

  private async startUpstream(rawId: string | null | undefined) {
    const id = this.parseContaboInstanceId(rawId);
    if (!id || !this.appConfig.contabo.isConfigured) return;
    await this.appConfig.contabo.startInstance(id);
  }

  private async rebootUpstream(rawId: string | null | undefined) {
    const id = this.parseContaboInstanceId(rawId);
    if (!id || !this.appConfig.contabo.isConfigured) return;
    await this.appConfig.contabo.restartInstance(id);
  }

  private async terminateUpstream(rawId: string | null | undefined) {
    const id = this.parseContaboInstanceId(rawId);
    if (!id || !this.appConfig.contabo.isConfigured) return;
    await this.appConfig.contabo.cancelInstance(id);
  }

  // ───────────────────────── Public Catalog ─────────────────────────

  async getPublicCatalog() {
    const plans = await this.prisma.vpsPlan.findMany({
      where: { isActive: true, isPublic: true },
      orderBy: [{ sortOrder: 'asc' }, { monthlyPriceCents: 'asc' }],
    });
    return {
      configured: this.isUpstreamConfigured,
      plans: plans.map((p) => this.serializePlan(p)),
      operatingSystems: CURATED_VPS_OPERATING_SYSTEMS.map((o) => ({
        code: o.code,
        name: o.name,
        family: o.family,
        description: o.description,
      })),
      regions: CONTABO_VPS_REGIONS,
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

    const synced = await this.syncInstancesFromContabo(rows);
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
    const synced = await this.syncSingleInstanceFromContabo(row);
    return this.serializeInstance(synced);
  }

  async createDraftOrder(params: {
    organizationId: string;
    actorId: string;
    planCode: string;
    osCode: string;
    region: string;
    interval?: 'MONTHLY' | 'ANNUAL';
    includeBackup?: boolean;
    label?: string;
    username?: string;
    rootPassword?: string;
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

    const regionDef = CONTABO_VPS_REGIONS.find((r) => r.code.toLowerCase() === String(params.region ?? '').trim().toLowerCase());
    if (!regionDef) {
      throw new AppError('VALIDATION_FAILED', `Unsupported region "${params.region}".`, HttpStatus.BAD_REQUEST);
    }

    const interval: 'MONTHLY' | 'ANNUAL' = params.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
    const monthlyPriceCents =
      osDef.family === 'WINDOWS' ? plan.windowsMonthlyPriceCents! : plan.monthlyPriceCents;
    const priceCents = interval === 'ANNUAL' ? monthlyPriceCents * 12 : monthlyPriceCents;
    const monthlyCostCents =
      osDef.family === 'WINDOWS'
        ? (plan.estimatedWindowsCostCents ?? plan.estimatedCostCents)
        : plan.estimatedCostCents;
    const estimatedCostCents = interval === 'ANNUAL' ? monthlyCostCents * 12 : monthlyCostCents;
    const cleanLabel =
      sanitizePlainText(params.label ?? '', 60) ||
      `${plan.name} (${regionDef.code.toUpperCase()})`;
    const hostname = toSafeHostname(cleanLabel);

    const chosenUsername = params.username?.trim()
      ? params.username.trim().toLowerCase()
      : 'administrator';
    const userErr = validateVpsUsername(chosenUsername);
    if (userErr) {
      throw new AppError('VALIDATION_FAILED', userErr, HttpStatus.BAD_REQUEST);
    }

    let encryptedPassword: string | null = null;
    if (params.rootPassword && params.rootPassword.length > 0) {
      const pwError = validateVpsRootPassword(params.rootPassword);
      if (pwError) {
        throw new AppError('VALIDATION_FAILED', pwError, HttpStatus.BAD_REQUEST);
      }
      encryptedPassword = this.appConfig.cipher.encryptJson({ password: params.rootPassword });
    }

    const includeBackup = Boolean(params.includeBackup);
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
        adminUsername: chosenUsername,
        connectPort: osDef.family === 'WINDOWS' ? 3389 : 22,
        encryptedPassword,
        priceCents,
        estimatedCostCents,
        interval,
        autoRenew: true,
        backupEnabled: includeBackup,
        backupPriceCents: VPS_BACKUP_ADDON_PRICE_CENTS,
        backupAutoRenew: includeBackup,
      },
      include: { plan: true },
    });

    const { totalCents: initialChargeCents } = this.getInitialOrderChargeCents(created);

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'vps.order.created',
      resourceType: 'VpsInstance',
      resourceId: created.id,
      metadata: {
        planCode: plan.code,
        osCode: osDef.code,
        region: regionDef.code,
        interval,
        priceCents,
        includeBackup,
        initialChargeCents,
        username: chosenUsername,
        customPasswordSet: Boolean(encryptedPassword),
      },
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    return {
      ...this.serializeInstance(created),
      amountCents: initialChargeCents,
    };
  }

  /**
   * Admin-granted Free Trial server. Deploys a real Cloud VPS immediately on the chosen plan at $0 with no
   * invoice. When `trialEnd` is reached, `runVpsRenewalCycle` automatically charges the organization's
   * default saved card the full plan price and converts the server into a normal paid subscription.
   */
  async createAdminTrialServer(params: {
    actorId: string;
    organizationId: string;
    planCode: string;
    osCode: string;
    region: string;
    interval?: 'MONTHLY' | 'ANNUAL';
    label?: string;
    username?: string;
    rootPassword?: string;
    trialStart: Date;
    trialEnd: Date;
    ipAddress?: string;
    requestId?: string;
  }) {
    if (!this.isUpstreamConfigured) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'Cloud VPS deployment is not configured on this platform yet.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const org = await this.prisma.organization.findUnique({
      where: { id: params.organizationId },
      include: { owner: { select: { id: true, name: true, email: true } } },
    });
    if (!org || org.deletedAt) {
      throw new AppError('NOT_FOUND', 'Client organization not found.', HttpStatus.NOT_FOUND);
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
      throw new AppError('VALIDATION_FAILED', `Windows Server is not offered on "${plan.name}".`, HttpStatus.BAD_REQUEST);
    }
    const regionDef = CONTABO_VPS_REGIONS.find(
      (r) => r.code.toLowerCase() === String(params.region ?? '').trim().toLowerCase(),
    );
    if (!regionDef) {
      throw new AppError('VALIDATION_FAILED', `Unsupported region "${params.region}".`, HttpStatus.BAD_REQUEST);
    }

    const now = new Date();
    if (!(params.trialEnd.getTime() > now.getTime())) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Free Trial end date must be in the future to deploy a trial server.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const interval: 'MONTHLY' | 'ANNUAL' = params.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
    const monthlyPriceCents = osDef.family === 'WINDOWS' ? plan.windowsMonthlyPriceCents! : plan.monthlyPriceCents;
    const priceCents = interval === 'ANNUAL' ? monthlyPriceCents * 12 : monthlyPriceCents;
    const monthlyCostCents =
      osDef.family === 'WINDOWS' ? (plan.estimatedWindowsCostCents ?? plan.estimatedCostCents) : plan.estimatedCostCents;
    const estimatedCostCents = interval === 'ANNUAL' ? monthlyCostCents * 12 : monthlyCostCents;
    const cleanLabel = sanitizePlainText(params.label ?? '', 60) || `${plan.name} (${regionDef.code.toUpperCase()})`;
    const hostname = toSafeHostname(cleanLabel);

    const chosenUsername = params.username?.trim() ? params.username.trim().toLowerCase() : 'administrator';
    const userErr = validateVpsUsername(chosenUsername);
    if (userErr) {
      throw new AppError('VALIDATION_FAILED', userErr, HttpStatus.BAD_REQUEST);
    }
    let encryptedPassword: string | null = null;
    if (params.rootPassword && params.rootPassword.length > 0) {
      const pwError = validateVpsRootPassword(params.rootPassword);
      if (pwError) {
        throw new AppError('VALIDATION_FAILED', pwError, HttpStatus.BAD_REQUEST);
      }
      encryptedPassword = this.appConfig.cipher.encryptJson({ password: params.rootPassword });
    }

    const trialStartedAt = params.trialStart.getTime() <= now.getTime() ? params.trialStart : now;
    const created = await this.prisma.vpsInstance.create({
      data: {
        organizationId: org.id,
        planId: plan.id,
        createdById: org.owner?.id ?? null,
        label: cleanLabel,
        hostname,
        osCode: osDef.code,
        osName: osDef.name,
        osFamily: osDef.family,
        regionCode: regionDef.code,
        regionName: regionDef.name,
        status: 'PENDING_PAYMENT',
        statusMessage: 'Deploying your Free Trial server…',
        adminUsername: chosenUsername,
        connectPort: osDef.family === 'WINDOWS' ? 3389 : 22,
        encryptedPassword,
        priceCents,
        estimatedCostCents,
        paidAmountCents: 0,
        interval,
        autoRenew: true,
        currentPeriodStart: trialStartedAt,
        currentPeriodEnd: params.trialEnd,
        isTrial: true,
        trialStartedAt,
        trialEndsAt: params.trialEnd,
        trialGrantedById: params.actorId,
        backupEnabled: false,
        backupAutoRenew: false,
      },
      include: { plan: true },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: org.id,
      action: 'vps.trial_server.created',
      resourceType: 'VpsInstance',
      resourceId: created.id,
      metadata: {
        planCode: plan.code,
        osCode: osDef.code,
        region: regionDef.code,
        interval,
        priceCents,
        trialEndsAt: params.trialEnd.toISOString(),
        noInvoice: true,
        autoBillsOnTrialEnd: true,
      },
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    const provisioned = await this.provisionOnContabo(created.id);

    const card = await this.prisma.paymentMethod.findFirst({
      where: { organizationId: org.id, status: 'ACTIVE', autoChargeReady: true, vaultTokenId: { not: null } },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      select: { brand: true, last4: true },
    });

    return {
      vps: this.serializeInstance(provisioned),
      autoBilling: {
        priceCents,
        interval,
        billingStartsAt: params.trialEnd.toISOString(),
        hasSavedCard: Boolean(card),
        cardBrand: card?.brand ?? null,
        cardLast4: card?.last4 ?? null,
        autoPayEnabled: Boolean(org.autoPayEnabled),
      },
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

    const { totalCents: orderAmountCents } = this.getInitialOrderChargeCents(vps);
    const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const customId = buildVpsCustomId(params.organizationId, vps.id, nonce);
    const cycleLabel = vps.interval === 'ANNUAL' ? 'Yearly USD' : 'Monthly USD';
    const backupTag = vps.backupEnabled ? ' + Cloud Backup' : '';
    const description = `Database Orbit VPS ${vps.plan.name}${backupTag} (${vps.osName} · ${cycleLabel})`;

    const order = await this.appConfig.paypal.createOrder({
      amountCents: orderAmountCents,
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
      metadata: { orderId: order.id, amountCents: orderAmountCents, includeBackup: vps.backupEnabled },
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    return { orderId: order.id, amountCents: orderAmountCents, currency: 'USD' };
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
    const { totalCents: requiredCents } = this.getInitialOrderChargeCents(vps);
    if (captured.amountCents < requiredCents) {
      throw new AppError('PAYMENT_REQUIRED', 'Captured amount is less than the required server order total.', HttpStatus.PAYMENT_REQUIRED);
    }

    // Idempotency guard: if already captured/provisioned, return current state
    if (vps.lastCaptureId === captured.captureId || (vps.status !== 'PENDING_PAYMENT' && vps.contaboInstanceId)) {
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
    const vpsInterval = vps.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
    const vpsCycleLabel = vpsInterval === 'ANNUAL' ? 'Yearly (12 Months)' : 'Monthly';
    const periodEnd = new Date(now.getTime() + billingIntervalDurationMs(vpsInterval));
    const withBackup = Boolean(vps.backupEnabled);

    const { savedPaymentMethodId } = await this.billingService.recordVerifiedVpsPayment({
      organizationId,
      actorId,
      vpsId: vps.id,
      description: `Database Orbit VPS — ${vps.plan.name}${withBackup ? ' + Automated Cloud Backup' : ''} (${vpsCycleLabel})`,
      subtext: `${vps.label} · ${vps.osName} · ${vps.regionName} (${vps.plan.vcpu} vCPU, ${Math.round(vps.plan.ramMb / 1024)} GB RAM, ${vps.plan.diskGb} GB SSD${withBackup ? ' · Cloud Backup Included' : ''})`,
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
        ...(withBackup
          ? {
              backupEnabled: true,
              backupPriceCents: vps.backupPriceCents || VPS_BACKUP_ADDON_PRICE_CENTS,
              backupPeriodStart: now,
              backupPeriodEnd: periodEnd,
              backupPurchasedAt: now,
              backupAutoRenew: true,
              backupCancelAtPeriodEnd: false,
              backupLastOrderId: captured.orderId,
              backupLastCaptureId: captured.captureId,
              backupLastAutoChargeAt: now,
              backupLastChargeError: null,
            }
          : {}),
        ...(savedPaymentMethodId ? { paymentMethodId: savedPaymentMethodId } : {}),
      },
      include: { plan: true },
    });

    const provisioned = await this.provisionOnContabo(vps.id);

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

    const { totalCents: chargeAmountCents } = this.getInitialOrderChargeCents(vps);
    const withBackup = Boolean(vps.backupEnabled);
    const vpsInterval = vps.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
    const vpsCycleLabel = vpsInterval === 'ANNUAL' ? 'Yearly (12 Months)' : 'Monthly';
    const charged = await this.appConfig.paypal.chargeVaultedPaymentToken({
      vaultTokenId: pm.vaultTokenId,
      amountCents: chargeAmountCents,
      description: `Database Orbit VPS ${vps.plan.name}${withBackup ? ' + Cloud Backup' : ''} (${vpsInterval === 'ANNUAL' ? 'Yearly USD' : 'Monthly USD'})`,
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
          amountCents: chargeAmountCents,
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
    const periodEnd = new Date(now.getTime() + billingIntervalDurationMs(vpsInterval));

    await this.billingService.recordVerifiedVpsPayment({
      organizationId: params.organizationId,
      actorId: params.actorId,
      vpsId: vps.id,
      description: `Database Orbit VPS — ${vps.plan.name}${withBackup ? ' + Automated Cloud Backup' : ''} (${vpsCycleLabel})`,
      subtext: `${vps.label} · ${vps.osName} · ${vps.regionName} (${vps.plan.vcpu} vCPU, ${Math.round(vps.plan.ramMb / 1024)} GB RAM, ${vps.plan.diskGb} GB SSD${withBackup ? ' · Cloud Backup Included' : ''})`,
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
        ...(withBackup
          ? {
              backupEnabled: true,
              backupPriceCents: vps.backupPriceCents || VPS_BACKUP_ADDON_PRICE_CENTS,
              backupPeriodStart: now,
              backupPeriodEnd: periodEnd,
              backupPurchasedAt: now,
              backupAutoRenew: true,
              backupCancelAtPeriodEnd: false,
              backupLastOrderId: charged.orderId,
              backupLastCaptureId: charged.captureId,
              backupLastAutoChargeAt: now,
              backupLastChargeError: null,
            }
          : {}),
      },
    });

    const provisioned = await this.provisionOnContabo(vps.id);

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

  // ───────────────────────── Automated Cloud VPS Backup Add-on ($1/mo) ─────────────────────────

  async createPayPalOrderForBackupAddon(params: {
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
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    if (!['ACTIVE', 'STOPPED', 'PROVISIONING', 'REINSTALLING'].includes(vps.status)) {
      throw new AppError(
        'CONFLICT',
        'Backup protection can only be added to an active or running virtual server.',
        HttpStatus.CONFLICT,
      );
    }
    if (vps.backupEnabled) {
      throw new AppError(
        'CONFLICT',
        'Automated Cloud Backup is already active on this virtual server.',
        HttpStatus.CONFLICT,
      );
    }

    const amountCents = VPS_BACKUP_ADDON_PRICE_CENTS;
    const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const customId = buildVpsBackupCustomId(params.organizationId, vps.id, nonce);
    const description = `Database Orbit Cloud VPS Backup — ${vps.label} (Monthly USD)`;

    const order = await this.appConfig.paypal.createOrder({
      amountCents,
      description,
      customId,
      vaultForRecurring: true,
    });

    await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: { backupLastOrderId: order.id },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'vps.backup_addon.order_created',
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      metadata: { orderId: order.id, amountCents },
      ipAddress: params.ipAddress,
      requestId: params.requestId,
    });

    return { orderId: order.id, amountCents, currency: 'USD' };
  }

  async capturePayPalOrderForBackupAddon(organizationId: string, orderId: string, actorId?: string) {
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

    const parsed = parseVpsBackupCustomId(captured.customId);
    let vps = parsed.vpsId
      ? await this.prisma.vpsInstance.findFirst({
          where: { id: parsed.vpsId, organizationId },
          include: { plan: true, organization: { select: { id: true, name: true } } },
        })
      : await this.prisma.vpsInstance.findFirst({
          where: { backupLastOrderId: orderId, organizationId },
          include: { plan: true, organization: { select: { id: true, name: true } } },
        });

    if (!vps) {
      throw new AppError('FORBIDDEN', 'Backup payment order does not match any server in this workspace.', HttpStatus.FORBIDDEN);
    }
    if (parsed.organizationId && parsed.organizationId !== organizationId) {
      throw new AppError('FORBIDDEN', 'Order does not belong to the active organization.', HttpStatus.FORBIDDEN);
    }
    if (captured.amountCents < VPS_BACKUP_ADDON_PRICE_CENTS) {
      throw new AppError('PAYMENT_REQUIRED', 'Captured amount is less than the $1.00 backup price.', HttpStatus.PAYMENT_REQUIRED);
    }

    if (vps.backupLastCaptureId === captured.captureId || vps.backupEnabled) {
      return {
        verified: true,
        orderId: captured.orderId,
        captureId: captured.captureId,
        amountCents: captured.amountCents,
        cardBrand: captured.cardBrand,
        cardLastDigits: captured.cardLastDigits,
        autoChargeReady: Boolean(captured.vaultTokenId),
        autoRenew: vps.backupAutoRenew,
        vps: this.serializeInstance(vps),
      };
    }

    const now = captured.paidAt;
    const periodEnd = new Date(now.getTime() + billingIntervalDurationMs('MONTHLY'));

    const { savedPaymentMethodId } = await this.billingService.recordVerifiedVpsPayment({
      organizationId,
      actorId,
      vpsId: vps.id,
      invoicePrefix: 'DO-BKP',
      description: 'Database Orbit Automated Cloud Backup (Monthly)',
      subtext: `${vps.label} (${vps.plan.name} · ${vps.regionName}) — Daily Automated Full-Server Backups`,
      orderId: captured.orderId,
      captureId: captured.captureId,
      customId: captured.customId ?? undefined,
      amountCents: captured.amountCents,
      paidAt: now,
      periodStart: now,
      periodEnd,
      ledgerIdempotencyKey: ledgerKey('paypal-vps-backup-paid', captured.captureId),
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

    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        backupEnabled: true,
        backupPriceCents: VPS_BACKUP_ADDON_PRICE_CENTS,
        backupPeriodStart: now,
        backupPeriodEnd: periodEnd,
        backupAutoRenew: true,
        backupCancelAtPeriodEnd: false,
        backupPurchasedAt: vps.backupPurchasedAt ?? now,
        backupLastOrderId: captured.orderId,
        backupLastCaptureId: captured.captureId,
        backupLastAutoChargeAt: now,
        backupLastChargeError: null,
        paidAmountCents: { increment: captured.amountCents },
        ...(savedPaymentMethodId && !vps.paymentMethodId ? { paymentMethodId: savedPaymentMethodId } : {}),
      },
      include: { plan: true },
    });

    await this.audit.log({
      actorId,
      organizationId,
      action: 'vps.backup_addon.activated',
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      metadata: { orderId: captured.orderId, captureId: captured.captureId, amountCents: captured.amountCents },
    });

    void this.notifications
      .create({
        organizationId,
        userId: actorId ?? vps.createdById ?? undefined,
        type: 'vps.backup.activated',
        title: `Automated Cloud Backup activated for "${vps.label}"`,
        body: `Your $1.00/mo Automated Cloud Backup subscription is active and listed in Active Subscriptions.`,
        metadata: { vpsId: vps.id, href: '/dashboard/backups' },
        sendEmail: false,
      })
      .catch(() => {});

    void this.notifyAdminsInApp({
      type: 'admin.vps.backup',
      title: `Backup Add-on Purchased: ${vps.label}`,
      body: `${vps.organization.name} activated Automated Cloud Backup ($1.00/mo) on "${vps.label}".`,
      metadata: { vpsId: vps.id, href: '/admin/vps' },
    }).catch(() => {});

    return {
      verified: true,
      orderId: captured.orderId,
      captureId: captured.captureId,
      amountCents: captured.amountCents,
      cardBrand: captured.cardBrand,
      cardLastDigits: captured.cardLastDigits,
      autoChargeReady: Boolean(captured.vaultTokenId),
      autoRenew: updated.backupAutoRenew,
      vps: this.serializeInstance(updated),
    };
  }

  async chargeSavedCardForBackupAddon(params: {
    organizationId: string;
    actorId: string;
    vpsId: string;
    paymentMethodId?: string;
  }) {
    const vps = await this.prisma.vpsInstance.findFirst({
      where: { id: params.vpsId, organizationId: params.organizationId },
      include: { plan: true, organization: { select: { id: true, name: true } } },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    if (!['ACTIVE', 'STOPPED', 'PROVISIONING', 'REINSTALLING'].includes(vps.status)) {
      throw new AppError(
        'CONFLICT',
        'Backup protection can only be added to an active or running virtual server.',
        HttpStatus.CONFLICT,
      );
    }
    if (vps.backupEnabled) {
      throw new AppError('CONFLICT', 'Automated Cloud Backup is already active on this server.', HttpStatus.CONFLICT);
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

    const amountCents = VPS_BACKUP_ADDON_PRICE_CENTS;
    const nonce = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    const customId = buildVpsBackupCustomId(params.organizationId, vps.id, nonce);
    const idempotencyKey = `cb-bkp-${vps.id.slice(-10)}-${nonce}`;
    const webUrl = this.appConfig.config.webPublicUrl.replace(/\/$/, '');

    const charged = await this.appConfig.paypal.chargeVaultedPaymentToken({
      vaultTokenId: pm.vaultTokenId,
      amountCents,
      description: `Database Orbit Cloud VPS Backup — ${vps.label} (Monthly USD)`,
      customId,
      idempotencyKey,
      isSubsequentRenewal: true,
      returnUrl: `${webUrl}/dashboard/backups?provider=paypal_vps_backup&vpsId=${encodeURIComponent(vps.id)}&status=approved`,
      cancelUrl: `${webUrl}/dashboard/backups?provider=paypal_vps_backup&vpsId=${encodeURIComponent(vps.id)}&status=cancelled`,
      previousNetworkTransaction: pm.networkTxId
        ? { id: pm.networkTxId, network: pm.networkTxNetwork, date: pm.networkTxDate }
        : undefined,
    });

    if (charged.status === 'PAYER_ACTION_REQUIRED') {
      await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: { backupLastOrderId: charged.orderId },
      });
      if (charged.payerActionUrl) {
        return {
          verified: false,
          requiresAction: true,
          orderId: charged.orderId,
          payerActionUrl: charged.payerActionUrl,
          amountCents,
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
      invoicePrefix: 'DO-BKP',
      description: 'Database Orbit Automated Cloud Backup (Monthly)',
      subtext: `${vps.label} (${vps.plan.name} · ${vps.regionName}) — Daily Automated Full-Server Backups`,
      orderId: charged.orderId,
      captureId: charged.captureId,
      customId,
      amountCents: charged.amountCents,
      paidAt: now,
      periodStart: now,
      periodEnd,
      ledgerIdempotencyKey: ledgerKey('paypal-vps-backup-paid', charged.captureId),
    });

    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        backupEnabled: true,
        backupPriceCents: VPS_BACKUP_ADDON_PRICE_CENTS,
        backupPeriodStart: now,
        backupPeriodEnd: periodEnd,
        backupAutoRenew: true,
        backupCancelAtPeriodEnd: false,
        backupPurchasedAt: vps.backupPurchasedAt ?? now,
        backupLastOrderId: charged.orderId,
        backupLastCaptureId: charged.captureId,
        backupLastAutoChargeAt: now,
        backupLastChargeError: null,
        paidAmountCents: { increment: charged.amountCents },
        paymentMethodId: pm.id,
      },
      include: { plan: true },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'vps.backup_addon.activated',
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      metadata: { orderId: charged.orderId, captureId: charged.captureId, amountCents: charged.amountCents, last4: pm.last4 },
    });

    void this.notifications
      .create({
        organizationId: params.organizationId,
        userId: params.actorId,
        type: 'vps.backup.activated',
        title: `Automated Cloud Backup activated for "${vps.label}"`,
        body: `Charged $1.00 USD on card ending in ${pm.last4}. Your Cloud Backup subscription is now active.`,
        metadata: { vpsId: vps.id, href: '/dashboard/backups' },
        sendEmail: false,
      })
      .catch(() => {});

    void this.notifyAdminsInApp({
      type: 'admin.vps.backup',
      title: `Backup Add-on Purchased: ${vps.label}`,
      body: `${vps.organization.name} activated Automated Cloud Backup ($1.00/mo) on "${vps.label}".`,
      metadata: { vpsId: vps.id, href: '/admin/vps' },
    }).catch(() => {});

    return {
      verified: true,
      orderId: charged.orderId,
      captureId: charged.captureId,
      amountCents: charged.amountCents,
      cardBrand: pm.brand,
      cardLastDigits: pm.last4,
      autoChargeReady: true,
      autoRenew: updated.backupAutoRenew,
      vps: this.serializeInstance(updated),
    };
  }

  async updateBackupAddon(params: {
    organizationId: string;
    actorId: string;
    vpsId: string;
    autoRenew?: boolean;
    cancelAtPeriodEnd?: boolean;
  }) {
    const vps = await this.prisma.vpsInstance.findFirst({
      where: { id: params.vpsId, organizationId: params.organizationId },
      include: { plan: true },
    });
    if (!vps) {
      throw new AppError('NOT_FOUND', 'Virtual server not found.', HttpStatus.NOT_FOUND);
    }
    if (!vps.backupEnabled) {
      throw new AppError('CONFLICT', 'Backup protection is not active on this server.', HttpStatus.CONFLICT);
    }

    const nextCancelAtEnd =
      params.cancelAtPeriodEnd !== undefined
        ? Boolean(params.cancelAtPeriodEnd)
        : params.autoRenew === true
          ? false
          : vps.backupCancelAtPeriodEnd;
    const nextAutoRenew =
      params.cancelAtPeriodEnd === true
        ? false
        : params.autoRenew !== undefined
          ? Boolean(params.autoRenew)
          : vps.backupAutoRenew;

    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        backupAutoRenew: nextAutoRenew,
        backupCancelAtPeriodEnd: nextCancelAtEnd,
      },
      include: { plan: true },
    });

    await this.audit.log({
      actorId: params.actorId,
      organizationId: params.organizationId,
      action: 'vps.backup_addon.updated',
      resourceType: 'VpsInstance',
      resourceId: vps.id,
      metadata: { autoRenew: nextAutoRenew, cancelAtPeriodEnd: nextCancelAtEnd },
    });

    return this.serializeInstance(updated);
  }

  /**
   * Provisions a paid VpsInstance on Contabo REST API v1 and encrypts the initial root/Administrator password.
   * Safe to call for initial fulfillment AND admin `retry-provision`.
   */
  async provisionOnContabo(vpsId: string) {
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
    if (vps.contaboInstanceId && (vps.status === 'ACTIVE' || vps.status === 'PROVISIONING')) {
      return vps;
    }

    try {
      const { imageId } = await this.appConfig.contabo.resolveImageId(vps.osCode);
      const productId = mapPlanToContaboProductId(vps.plan.contaboProductId, vps.plan.allocatedVcpu ?? vps.plan.vcpu);

      let chosenRootPassword: string | undefined;
      if (vps.encryptedPassword) {
        try {
          const decrypted = this.appConfig.cipher.decryptJson<{ password?: string }>(vps.encryptedPassword);
          if (decrypted?.password) chosenRootPassword = decrypted.password;
        } catch {
          // Fallback to freshly generated password if decryption ever fails
        }
      }

      const remote = await this.appConfig.contabo.createInstance({
        region: mapRegionToContabo(vps.regionCode),
        productId,
        imageId,
        displayName: `do-${vps.id.slice(-8)}-${vps.label}`.slice(0, 64),
        hostname: vps.hostname,
        osFamily: vps.osFamily,
        adminUsername: vps.adminUsername || 'administrator',
        ...(chosenRootPassword ? { rootPassword: chosenRootPassword } : {}),
      });

      const upstreamId = remote.instanceId;
      const resolvedIp = remote.mainIp ?? vps.mainIp;
      const resolvedUsername = remote.defaultUser || vps.adminUsername || 'administrator';
      let encryptedPassword: string | null = vps.encryptedPassword;
      if (remote.generatedPassword) {
        encryptedPassword = this.appConfig.cipher.encryptJson({ password: remote.generatedPassword });
      }
      const isReady = remote.status === 'running' && Boolean(remote.mainIp);

      const updated = await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          contaboInstanceId: upstreamId,
          contaboImageId: imageId,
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
      const clientSafeMsg = sanitizeClientFacingError(msg);
      logger.error({ vpsId: vps.id, err: msg }, 'Contabo VPS provisioning failed');

      const failed = await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          status: 'FAILED',
          statusMessage: `Automatic deployment encountered an error: ${clientSafeMsg.slice(0, 220)}. Our engineering team has been alerted.`,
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

  private shouldSyncFromContabo(row: { contaboInstanceId?: string | null; status: string }): boolean {
    return Boolean(
      row.contaboInstanceId &&
        row.status !== 'CANCELED' &&
        row.status !== 'PENDING_PAYMENT' &&
        row.status !== 'FAILED',
    );
  }

  private async getRemoteInstanceMap(): Promise<Map<string, ContaboRemoteInstance>> {
    if (this.remoteListCache && Date.now() - this.remoteListCache.fetchedAt < REMOTE_LIST_SYNC_TTL_MS) {
      return this.remoteListCache.byId;
    }
    if (this.remoteListInFlight) {
      return this.remoteListInFlight;
    }
    this.remoteListInFlight = (async () => {
      const items = await this.appConfig.contabo.listInstances();
      const byId = new Map<string, ContaboRemoteInstance>();
      for (const item of items) {
        if (item.instanceId) {
          byId.set(item.instanceId, item);
        }
      }
      this.remoteListCache = { fetchedAt: Date.now(), byId };
      return byId;
    })().finally(() => {
      this.remoteListInFlight = null;
    });
    return this.remoteListInFlight;
  }

  private async applyRemoteContaboState(row: any, remote: ContaboRemoteInstance) {
    const nextIp: string | null = remote.mainIp ?? row.mainIp ?? null;
    const nextRegion = remote.region
      ? resolveCatalogRegionFromContabo(remote.region, remote.regionName)
      : null;
    const canUpdateStatus =
      row.status === 'PROVISIONING' ||
      row.status === 'REINSTALLING' ||
      row.status === 'ACTIVE' ||
      row.status === 'STOPPED';
    const remoteReady = (remote.status === 'running' || remote.status === 'stopped') && Boolean(nextIp);
    const wasProvisioning = row.status === 'PROVISIONING';

    const updateData: Record<string, unknown> = {};
    if (nextIp !== (row.mainIp ?? null)) {
      updateData.mainIp = nextIp;
    }
    if (nextRegion && (nextRegion.code !== row.regionCode || nextRegion.name !== row.regionName)) {
      updateData.regionCode = nextRegion.code;
      updateData.regionName = nextRegion.name;
    }

    let resolvedStatus = row.status;
    if (canUpdateStatus && remoteReady) {
      const nextStatus = remote.status === 'stopped' ? 'STOPPED' : 'ACTIVE';
      if (nextStatus !== row.status) {
        updateData.status = nextStatus;
        updateData.statusMessage =
          nextStatus === 'ACTIVE'
            ? 'Server is active and ready for connections.'
            : 'Server is powered off.';
        resolvedStatus = nextStatus;
      }
    }

    if (Object.keys(updateData).length === 0) {
      return row;
    }

    const updated = await this.prisma.vpsInstance.update({
      where: { id: row.id },
      data: updateData,
      include: {
        plan: true,
        organization: {
          select: {
            id: true,
            name: true,
            billingEmail: true,
            owner: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });
    if (wasProvisioning && resolvedStatus === 'ACTIVE') {
      await this.notifyClientServerReady(updated, updated.organization);
    }
    return updated;
  }

  private async syncSingleInstanceFromContabo(row: any) {
    const instanceId = this.parseContaboInstanceId(row.contaboInstanceId);
    if (!instanceId || !this.appConfig.contabo.isConfigured || !this.shouldSyncFromContabo(row)) {
      return row;
    }
    try {
      const remote = await this.appConfig.contabo.getInstance(instanceId);
      if (this.remoteListCache) {
        this.remoteListCache.byId.set(instanceId, remote);
      }
      return await this.applyRemoteContaboState(row, remote);
    } catch (err) {
      logger.warn({ vpsId: row.id, err: (err as Error).message }, 'Failed syncing VPS instance state');
      return row;
    }
  }

  private async syncInstancesFromContabo(rows: any[]) {
    if (!this.appConfig.contabo.isConfigured || !rows.some((r) => this.shouldSyncFromContabo(r))) {
      return rows;
    }
    let byId: Map<string, ContaboRemoteInstance>;
    try {
      byId = await this.getRemoteInstanceMap();
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Failed batch syncing VPS instances from Contabo');
      return rows;
    }
    return Promise.all(
      rows.map(async (row) => {
        const instanceId = this.parseContaboInstanceId(row.contaboInstanceId);
        if (!instanceId || !this.shouldSyncFromContabo(row)) return row;
        const remote = byId.get(instanceId);
        if (!remote) return row;
        try {
          return await this.applyRemoteContaboState(row, remote);
        } catch (err) {
          logger.warn({ vpsId: row.id, err: (err as Error).message }, 'Failed updating synced VPS row');
          return row;
        }
      }),
    );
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
    username?: string;
    rootPassword?: string;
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
    const instanceId = this.parseContaboInstanceId(vps.contaboInstanceId);
    if (!instanceId || ['PENDING_PAYMENT', 'SUSPENDED', 'CANCELED', 'FAILED'].includes(vps.status)) {
      throw new AppError(
        'CONFLICT',
        `Cannot ${params.action} a server while its status is ${vps.status}.`,
        HttpStatus.CONFLICT,
      );
    }

    let nextStatus = vps.status;
    let statusMessage = vps.statusMessage;
    let encryptedPassword = vps.encryptedPassword;
    let nextAdminUsername = vps.adminUsername;

    try {
      if (params.action === 'start') {
        await this.startUpstream(vps.contaboInstanceId);
        nextStatus = 'ACTIVE';
        statusMessage = 'Server started.';
      } else if (params.action === 'stop') {
        await this.stopUpstream(vps.contaboInstanceId);
        nextStatus = 'STOPPED';
        statusMessage = 'Server powered off. Billing continues until canceled.';
      } else if (params.action === 'reboot') {
        await this.rebootUpstream(vps.contaboInstanceId);
        nextStatus = 'ACTIVE';
        statusMessage = 'Reboot signal sent to server.';
      } else if (params.action === 'reinstall') {
        const chosenUsername = params.username?.trim()
          ? params.username.trim().toLowerCase()
          : (vps.adminUsername || 'administrator').toLowerCase();
        const userErr = validateVpsUsername(chosenUsername);
        if (userErr) {
          throw new AppError('VALIDATION_FAILED', userErr, HttpStatus.BAD_REQUEST);
        }
        let chosenPassword: string | undefined;
        if (params.rootPassword && params.rootPassword.length > 0) {
          const pwError = validateVpsRootPassword(params.rootPassword);
          if (pwError) {
            throw new AppError('VALIDATION_FAILED', pwError, HttpStatus.BAD_REQUEST);
          }
          chosenPassword = params.rootPassword;
        }
        const { imageId } = await this.appConfig.contabo.resolveImageId(vps.osCode);
        const reinstalled = await this.appConfig.contabo.reinstallInstance({
          instanceId,
          imageId,
          hostname: vps.hostname,
          osFamily: vps.osFamily,
          adminUsername: chosenUsername,
          ...(chosenPassword ? { rootPassword: chosenPassword } : {}),
        });
        if (reinstalled.generatedPassword) {
          encryptedPassword = this.appConfig.cipher.encryptJson({ password: reinstalled.generatedPassword });
        }
        nextAdminUsername = reinstalled.defaultUser || chosenUsername;
        nextStatus = 'REINSTALLING';
        statusMessage = chosenPassword
          ? `Reinstalling ${vps.osName} for user "${nextAdminUsername}" with your custom password.`
          : `Reinstalling ${vps.osName} for user "${nextAdminUsername}". A fresh password has been generated.`;
      } else {
        throw new AppError('VALIDATION_FAILED', 'Invalid server action.', HttpStatus.BAD_REQUEST);
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      logger.error({ vpsId: vps.id, action: params.action, err: (err as Error).message }, 'Client VPS action failed');
      throw new AppError(
        'INFRASTRUCTURE_ERROR',
        'Could not complete the requested server action right now. Please try again in a moment.',
        HttpStatus.BAD_GATEWAY,
      );
    }

    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: { status: nextStatus, statusMessage, encryptedPassword, adminUsername: nextAdminUsername },
      include: { plan: true },
    });

    this.remoteListCache = null;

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
    includeBackup?: boolean;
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

    const allowBackupDraftUpdate = params.includeBackup !== undefined && vps.status === 'PENDING_PAYMENT';

    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        ...(cleanLabel !== undefined ? { label: cleanLabel } : {}),
        ...(params.autoRenew !== undefined
          ? { autoRenew: Boolean(params.autoRenew), ...(params.autoRenew ? { cancelAtPeriodEnd: false } : {}) }
          : {}),
        ...(allowBackupDraftUpdate
          ? {
              backupEnabled: Boolean(params.includeBackup),
              backupPriceCents: VPS_BACKUP_ADDON_PRICE_CENTS,
              backupAutoRenew: Boolean(params.includeBackup),
            }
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
      metadata: { label: cleanLabel, autoRenew: params.autoRenew, includeBackup: allowBackupDraftUpdate ? Boolean(params.includeBackup) : undefined },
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
    try {
      await this.terminateUpstream(vps.contaboInstanceId);
    } catch (err) {
      logger.error({ vpsId: vps.id, err: (err as Error).message }, 'Client VPS termination failed');
      throw new AppError(
        'INFRASTRUCTURE_ERROR',
        'Could not terminate the server right now. Please try again shortly or contact support.',
        HttpStatus.BAD_GATEWAY,
      );
    }
    const updated = await this.prisma.vpsInstance.update({
      where: { id: vps.id },
      data: {
        status: 'CANCELED',
        autoRenew: false,
        cancelAtPeriodEnd: false,
        backupEnabled: false,
        backupAutoRenew: false,
        backupCancelAtPeriodEnd: false,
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
        await this.terminateUpstream(vps.contaboInstanceId);
        await this.prisma.vpsInstance.update({
          where: { id: vps.id },
          data: {
            status: 'CANCELED',
            canceledAt: now,
            autoRenew: false,
            cancelAtPeriodEnd: false,
            backupEnabled: false,
            backupAutoRenew: false,
            backupCancelAtPeriodEnd: false,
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
        await this.terminateUpstream(vps.contaboInstanceId);
        await this.prisma.vpsInstance.update({
          where: { id: vps.id },
          data: {
            status: 'CANCELED',
            canceledAt: now,
            autoRenew: false,
            backupEnabled: false,
            backupAutoRenew: false,
            backupCancelAtPeriodEnd: false,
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

    // 2b. Free Trial servers ending within 3 days → remind the client (auto-billing date + card status)
    const trialReminderCutoff = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    const endingTrials = await this.prisma.vpsInstance.findMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        isTrial: true,
        status: { in: ['ACTIVE', 'STOPPED'] },
        cancelAtPeriodEnd: false,
        trialReminderSentAt: null,
        trialEndsAt: { gt: now, lte: trialReminderCutoff },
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
      },
      take: 30,
    });
    for (const vps of endingTrials) {
      try {
        const card = vps.organization.paymentMethods[0];
        const endLabel = (vps.trialEndsAt ?? now).toLocaleDateString('en-US', {
          year: 'numeric',
          month: 'short',
          day: '2-digit',
          timeZone: 'UTC',
        });
        const cycleLabel = vps.interval === 'ANNUAL' ? 'year' : 'month';
        await this.notifications
          .create({
            organizationId: vps.organizationId,
            userId: vps.createdById ?? undefined,
            type: 'vps.trial_ending',
            title: `Free Trial for "${vps.label}" ends ${endLabel}`,
            body: card
              ? `Your Free Trial ends on ${endLabel}. Your ${card.brand} card ending in ${card.last4} will be charged $${(vps.priceCents / 100).toFixed(2)} USD per ${cycleLabel} automatically to keep your server running. Cancel the server before then if you do not want to continue.`
              : `Your Free Trial ends on ${endLabel}, but no saved payment card was found. Add a card in Payment Settings before then — otherwise your server ($${(vps.priceCents / 100).toFixed(2)} USD per ${cycleLabel}) will be suspended.`,
            metadata: {
              vpsId: vps.id,
              href: card ? `/dashboard/vps/${encodeURIComponent(vps.id)}` : '/dashboard/payment-settings',
            },
          })
          .catch(() => {});
        await this.prisma.vpsInstance.update({ where: { id: vps.id }, data: { trialReminderSentAt: now } });
      } catch (err) {
        logger.warn({ vpsId: vps.id, err: (err as Error).message }, 'Failed sending Free Trial ending reminder');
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
      // Free Trial servers always go through billing/dunning when the trial ends, even if auto-pay is off,
      // so an expired trial can never stay online for free.
      if (!vps.organization.autoPayEnabled && !vps.isTrial) continue;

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
        if (vps.isTrial && !vps.organization.autoPayEnabled) {
          throw new Error('Auto-pay is turned off, so the Free Trial could not convert to a paid server.');
        }
        if (!pm?.vaultTokenId) {
          throw new Error(
            vps.isTrial
              ? 'No saved payment card on file to continue after the Free Trial.'
              : 'No saved payment card available for VPS renewal.',
          );
        }
        const vpsInterval = vps.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
        const vpsCycleLabel = vpsInterval === 'ANNUAL' ? 'Yearly (12 Months)' : 'Monthly';
        const customId = buildVpsCustomId(vps.organizationId, vps.id, `ren${Date.now().toString(36)}`);
        const charged = await this.appConfig.paypal.chargeVaultedPaymentToken({
          vaultTokenId: pm.vaultTokenId,
          amountCents: vps.priceCents,
          description: `Database Orbit VPS ${vps.plan.name} Renewal (${vpsInterval === 'ANNUAL' ? 'Yearly USD' : 'Monthly USD'})`,
          customId,
          idempotencyKey: cycleKey,
          isSubsequentRenewal: true,
          previousNetworkTransaction: pm.networkTxId
            ? { id: pm.networkTxId, network: pm.networkTxNetwork, date: pm.networkTxDate }
            : undefined,
        });

        if (charged.status !== 'COMPLETED') {
          throw new Error(`VPS renewal card charge returned status ${charged.status}`);
        }

        const nextEnd = new Date(now.getTime() + billingIntervalDurationMs(vpsInterval));
        await this.billingService.recordVerifiedVpsPayment({
          organizationId: vps.organizationId,
          vpsId: vps.id,
          description: vps.isTrial
            ? `Database Orbit VPS — ${vps.plan.name} First Payment After Free Trial (${vpsCycleLabel})`
            : `Database Orbit VPS — ${vps.plan.name} Renewal (${vpsCycleLabel})`,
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
            isTrial: false,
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
            title: vps.isTrial
              ? `Free Trial ended — "${vps.label}" is now a paid server`
              : `Server "${vps.label}" renewed`,
            body: vps.isTrial
              ? `Your Free Trial ended and the first ${vpsCycleLabel.toLowerCase()} payment ($${(charged.amountCents / 100).toFixed(2)} USD) was charged to card ending in ${pm.last4}. Your server stays online and renews automatically.`
              : `${vpsCycleLabel} renewal ($${(charged.amountCents / 100).toFixed(2)} USD) succeeded on card ending in ${pm.last4}.`,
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
          await this.stopUpstream(vps.contaboInstanceId).catch(() => {});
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

    // 4. End scheduled Backup Add-on cancellations & auto-renew active $1/mo Backup Add-ons
    await this.prisma.vpsInstance.updateMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        backupEnabled: true,
        backupCancelAtPeriodEnd: true,
        backupPeriodEnd: { lte: now },
      },
      data: {
        backupEnabled: false,
        backupCancelAtPeriodEnd: false,
        backupAutoRenew: false,
      },
    });

    const dueBackups = await this.prisma.vpsInstance.findMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        status: { in: ['ACTIVE', 'STOPPED'] },
        backupEnabled: true,
        backupAutoRenew: true,
        backupCancelAtPeriodEnd: false,
        backupPeriodEnd: { lte: new Date(now.getTime() + 60_000) },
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

    for (const vps of dueBackups) {
      if (!vps.organization.autoPayEnabled) continue;
      const pm =
        (vps.paymentMethod?.status === 'ACTIVE' && vps.paymentMethod.vaultTokenId ? vps.paymentMethod : null) ??
        vps.organization.paymentMethods[0] ??
        null;
      const amountCents = vps.backupPriceCents || VPS_BACKUP_ADDON_PRICE_CENTS;
      const anchor = (vps.backupPeriodEnd ?? now).toISOString().slice(0, 16);
      const cycleKey = `cb-bkp-auto-${vps.id.slice(-10)}-${anchor.replace(/[^0-9A-Za-z]/g, '')}`.slice(0, 96);
      const ledgerIdempotency = ledgerKey('vps-backup-auto-renew', cycleKey);

      const alreadyCharged = await this.prisma.billingLedgerEntry.findUnique({
        where: { idempotencyKey: ledgerIdempotency },
      });
      if (alreadyCharged) continue;

      try {
        if (!pm?.vaultTokenId) {
          throw new Error('No saved payment card available for monthly Backup Protection renewal.');
        }
        const customId = buildVpsBackupCustomId(vps.organizationId, vps.id, `ren${Date.now().toString(36)}`);
        const charged = await this.appConfig.paypal.chargeVaultedPaymentToken({
          vaultTokenId: pm.vaultTokenId,
          amountCents,
          description: `Database Orbit Automated Cloud Backup Renewal — ${vps.label} (Monthly USD)`,
          customId,
          idempotencyKey: cycleKey,
          isSubsequentRenewal: true,
          previousNetworkTransaction: pm.networkTxId
            ? { id: pm.networkTxId, network: pm.networkTxNetwork, date: pm.networkTxDate }
            : undefined,
        });
        if (charged.status !== 'COMPLETED') {
          throw new Error(`Backup renewal charge returned status ${charged.status}`);
        }
        const nextEnd = new Date(now.getTime() + billingIntervalDurationMs('MONTHLY'));
        await this.billingService.recordVerifiedVpsPayment({
          organizationId: vps.organizationId,
          vpsId: vps.id,
          invoicePrefix: 'DO-BKP',
          description: 'Database Orbit Automated Cloud Backup Renewal (Monthly)',
          subtext: `${vps.label} (${vps.plan.name} · ${vps.regionName})`,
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
            backupPeriodStart: now,
            backupPeriodEnd: nextEnd,
            backupLastAutoChargeAt: charged.paidAt,
            backupLastChargeError: null,
          },
        });
        summary.renewed += 1;
      } catch (err) {
        const reason = (err as Error).message || 'Automatic Backup Protection renewal failed';
        await this.prisma.vpsInstance.update({
          where: { id: vps.id },
          data: { backupLastChargeError: reason.slice(0, 240) },
        });
        summary.failed += 1;
      }
    }

    return summary;
  }

  // ───────────────────────── Admin Operations & Plans CRUD ─────────────────────────

  async testContaboConnection() {
    const checkedAt = new Date().toISOString();
    if (!this.appConfig.contabo.isConfigured) {
      return {
        configured: false,
        status: 'UNCONFIGURED' as const,
        balanceCents: null,
        pendingChargesCents: null,
        accountName: null,
        error: 'Set CONTABO_CLIENT_ID, CONTABO_CLIENT_SECRET, CONTABO_API_USER, and CONTABO_API_PASSWORD in /opt/database-orbit/.env.',
        checkedAt,
      };
    }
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

  async getAdminOverview() {
    const [contabo, allInstances] = await Promise.all([
      this.testContaboConnection(),
      this.prisma.vpsInstance.findMany({
        select: {
          status: true,
          interval: true,
          priceCents: true,
          estimatedCostCents: true,
          backupEnabled: true,
          backupPriceCents: true,
        },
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
        const monthlyPrice = inst.interval === 'ANNUAL' ? Math.round(inst.priceCents / 12) : inst.priceCents;
        const monthlyCost = inst.interval === 'ANNUAL' ? Math.round(inst.estimatedCostCents / 12) : inst.estimatedCostCents;
        monthlyRecurringCents += monthlyPrice + (inst.backupEnabled ? (inst.backupPriceCents || VPS_BACKUP_ADDON_PRICE_CENTS) : 0);
        estimatedMonthlyCostCents += monthlyCost;
      }
    }

    return { contabo, counts, monthlyRecurringCents, estimatedMonthlyCostCents };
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
    const synced = await this.syncInstancesFromContabo(rows);
    return synced.map((r) => this.serializeAdminInstance(r));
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
      await this.provisionOnContabo(vps.id);
    } else if (params.action === 'terminate') {
      await this.terminateUpstream(vps.contaboInstanceId);
      await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          status: 'CANCELED',
          canceledAt: new Date(),
          autoRenew: false,
          cancelAtPeriodEnd: false,
          backupEnabled: false,
          backupAutoRenew: false,
          backupCancelAtPeriodEnd: false,
          encryptedPassword: null,
          statusMessage: 'Terminated by platform administrator.',
        },
      });
    } else if (params.action === 'suspend') {
      await this.stopUpstream(vps.contaboInstanceId).catch(() => {});
      await this.prisma.vpsInstance.update({
        where: { id: vps.id },
        data: {
          status: 'SUSPENDED',
          suspendedAt: new Date(),
          statusMessage: 'Suspended by platform administrator.',
        },
      });
    } else if (params.action === 'resume') {
      await this.startUpstream(vps.contaboInstanceId);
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
      if (!vps.contaboInstanceId) {
        throw new AppError('CONFLICT', 'No Contabo server instance is attached yet.', HttpStatus.CONFLICT);
      }
      if (params.action === 'start') {
        await this.startUpstream(vps.contaboInstanceId);
        await this.prisma.vpsInstance.update({ where: { id: vps.id }, data: { status: 'ACTIVE', statusMessage: 'Started by administrator.' } });
      } else if (params.action === 'stop') {
        await this.stopUpstream(vps.contaboInstanceId);
        await this.prisma.vpsInstance.update({ where: { id: vps.id }, data: { status: 'STOPPED', statusMessage: 'Powered off by administrator.' } });
      } else {
        await this.rebootUpstream(vps.contaboInstanceId);
        await this.prisma.vpsInstance.update({ where: { id: vps.id }, data: { statusMessage: 'Reboot initiated by administrator.' } });
      }
    } else {
      throw new AppError('VALIDATION_FAILED', `Unsupported admin action "${params.action}".`, HttpStatus.BAD_REQUEST);
    }

    this.remoteListCache = null;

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
      contaboProductId: string;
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
      contaboProductId: mapPlanToContaboProductId(p.contaboProductId, p.allocatedVcpu ?? p.vcpu),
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
    const contaboProductId = sanitizePlainText(body?.contaboProductId ?? '', 60).toUpperCase();
    if (!contaboProductId) {
      throw new AppError('VALIDATION_FAILED', 'Contabo product ID (e.g. V153–V158) is required.', HttpStatus.BAD_REQUEST);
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
        contaboProductId,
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
      metadata: { name: created.name, monthlyPriceCents: created.monthlyPriceCents, contaboProductId: created.contaboProductId },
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
        ...(body.contaboProductId !== undefined
          ? { contaboProductId: sanitizePlainText(body.contaboProductId, 60).toUpperCase() }
          : {}),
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
