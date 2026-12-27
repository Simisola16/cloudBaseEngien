import { Body, Controller, Get, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { buildPaginationMeta, normalizePagination } from '@cloudbase/shared';
import { CurrentAuth, RequireOrg, RequirePermissions, type AuthContext } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { paginated } from '../common/envelope';

@ApiTags('Usage & Dashboard')
@ApiBearerAuth()
@Controller()
export class UsageController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('usage')
  @RequireOrg()
  @RequirePermissions('usage:read')
  async listUsage(
    @CurrentAuth() auth: AuthContext,
    @Query('type') usageType?: string,
    @Query('resourceId') resourceId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where: Record<string, unknown> = {
      organizationId: auth.organizationId!,
      ...(usageType ? { usageType } : {}),
      ...(resourceId ? { resourceId } : {}),
      ...(from || to
        ? {
            recordedAt: {
              ...(from ? { gte: new Date(from) } : {}),
              ...(to ? { lte: new Date(to) } : {}),
            },
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.usageRecord.findMany({ where: where as never, orderBy: { recordedAt: 'desc' }, skip: p.skip, take: p.take }),
      this.prisma.usageRecord.count({ where: where as never }),
    ]);
    return paginated(
      rows.map((r) => ({ ...r, quantity: Number(r.quantity) })),
      buildPaginationMeta(p.page, p.pageSize, total),
    );
  }

  @Get('usage/summary')
  @RequireOrg()
  @RequirePermissions('usage:read')
  async summary(@CurrentAuth() auth: AuthContext, @Query('period') periodQuery?: string) {
    const orgId = auth.organizationId!;
    const period = periodQuery === 'daily' ? 'DAILY' : 'MONTHLY';
    const [summaries, org, instances, buckets] = await Promise.all([
      this.prisma.usageSummary.findMany({
        where: { organizationId: orgId, period },
        orderBy: { periodStart: 'asc' },
        take: 120,
      }),
      this.prisma.organization.findUnique({ where: { id: orgId } }),
      this.prisma.databaseInstance.count({
        where: { organizationId: orgId, deletedAt: null, status: { notIn: ['DELETED', 'FAILED'] } },
      }),
      this.prisma.storageBucket.findMany({ where: { organizationId: orgId, deletedAt: null } }),
    ]);

    let estimatedCents = 0;
    let finalizedCents = 0;
    const byTypeMap = new Map<string, { usageType: string; unit: string; quantity: number; estimatedCents: number; finalizedCents: number }>();
    const seriesMap = new Map<string, { date: string; estimatedCents: number; finalizedCents: number; quantity: number }>();

    for (const row of summaries) {
      const qty = Number(row.quantity);
      estimatedCents += row.estimatedCostCents;
      finalizedCents += row.finalizedCostCents;

      const cur = byTypeMap.get(row.usageType) ?? {
        usageType: row.usageType,
        unit: row.unit,
        quantity: 0,
        estimatedCents: 0,
        finalizedCents: 0,
      };
      cur.quantity += qty;
      cur.estimatedCents += row.estimatedCostCents;
      cur.finalizedCents += row.finalizedCostCents;
      byTypeMap.set(row.usageType, cur);

      const dateKey = row.periodStart.toISOString().slice(0, 10);
      const pt = seriesMap.get(dateKey) ?? { date: dateKey, estimatedCents: 0, finalizedCents: 0, quantity: 0 };
      pt.estimatedCents += row.estimatedCostCents;
      pt.finalizedCents += row.finalizedCostCents;
      pt.quantity += qty;
      seriesMap.set(dateKey, pt);
    }

    const storageGb =
      (byTypeMap.get('STORAGE_GB')?.quantity ?? 0) +
      buckets.reduce((a, b) => a + Number(b.sizeBytes), 0) / 1024 ** 3;
    const transferGb = byTypeMap.get('DATA_TRANSFER_GB')?.quantity ?? 0;

    const budgetCents = org?.monthlyBudgetCents ?? null;
    const percentUsed = budgetCents && budgetCents > 0 ? Math.round((estimatedCents / budgetCents) * 100) : null;

    return {
      period: period.toLowerCase(),
      totals: { estimatedCents, finalizedCents },
      byType: [...byTypeMap.values()],
      series: [...seriesMap.values()],
      current: {
        instances,
        storageGb: Math.round(storageGb * 100) / 100,
        transferGb: Math.round(transferGb * 100) / 100,
      },
      budget: {
        monthlyBudgetCents: budgetCents,
        thresholdPercent: org?.budgetAlertThresholdPercent ?? 80,
        spentEstimatedCents: estimatedCents,
        percentUsed,
      },
    };
  }

  @Put('usage/budget')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async updateBudget(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { monthlyBudgetCents: number | null; thresholdPercent?: number },
  ) {
    const threshold = Math.min(100, Math.max(10, Number(body?.thresholdPercent ?? 80)));
    const updated = await this.prisma.organization.update({
      where: { id: auth.organizationId! },
      data: {
        monthlyBudgetCents: body.monthlyBudgetCents,
        budgetAlertThresholdPercent: threshold,
      },
    });
    return {
      monthlyBudgetCents: updated.monthlyBudgetCents,
      thresholdPercent: updated.budgetAlertThresholdPercent,
    };
  }

  @Get('dashboard/overview')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async dashboardOverview(@CurrentAuth() auth: AuthContext) {
    const orgId = auth.organizationId!;
    const [instances, buckets, subscription, summaries, invoices, auditLogs, assignedAudit] = await Promise.all([
      this.prisma.databaseInstance.findMany({
        where: { organizationId: orgId, deletedAt: null },
        include: { provider: { select: { code: true, name: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.storageBucket.findMany({ where: { organizationId: orgId, deletedAt: null } }),
      this.prisma.subscription.findFirst({
        where: { organizationId: orgId },
        include: { plan: true },
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.usageSummary.findMany({
        where: { organizationId: orgId, period: 'DAILY' },
        orderBy: { periodStart: 'desc' },
        take: 30,
      }),
      this.prisma.invoice.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' }, take: 5 }),
      this.prisma.auditLog.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' }, take: 10 }),
      this.prisma.auditLog.findFirst({
        where: { organizationId: orgId, action: 'admin.subscription.assigned' },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const activeDeployments = instances.filter((i) => i.status === 'ACTIVE').length;
    const failedDeployments = instances.filter((i) => i.status === 'FAILED').length;
    const storageGb =
      Math.round(
        (instances.reduce((a, i) => a + (i.storageGb ?? 0), 0) +
          buckets.reduce((a, b) => a + Number(b.sizeBytes), 0) / 1024 ** 3) *
          100,
      ) / 100;
    const transferGbMonth = summaries
      .filter((s) => s.usageType === 'DATA_TRANSFER_GB')
      .reduce((a, s) => a + Number(s.quantity), 0);

    const spendEstimatedCents = summaries.reduce((a, s) => a + s.estimatedCostCents, 0);
    const spendFinalizedCents = invoices.filter((i) => i.status === 'PAID').reduce((a, i) => a + i.amountPaidCents, 0);

    return {
      activeDeployments,
      totalDeployments: instances.length,
      healthyDeployments: activeDeployments,
      failedDeployments,
      storageGb,
      bucketCount: buckets.length,
      transferGbMonth: Math.round(transferGbMonth * 100) / 100,
      subscription: subscription
        ? {
            id: subscription.id,
            planName: subscription.plan.name,
            planCode: subscription.plan.code,
            status: subscription.status,
            interval: subscription.interval,
            isCustomPricing: subscription.plan.isCustomPricing,
            customPriceCents: subscription.customPriceCents,
            paymentProvider: subscription.paymentProvider,
            currentPeriodStart: subscription.currentPeriodStart,
            currentPeriodEnd: subscription.currentPeriodEnd,
            assignedNote:
              assignedAudit && assignedAudit.resourceId === subscription.id
                ? ((assignedAudit.metadata as Record<string, unknown>)?.note as string | undefined) ?? null
                : null,
          }
        : null,
      spendEstimatedCents,
      spendFinalizedCents,
      databaseHealth: instances.slice(0, 10).map((i) => ({
        id: i.id,
        name: i.name,
        status: i.status,
        engine: i.engine,
        region: i.region,
        provider: i.provider.name,
      })),
      recentActivity: auditLogs.map((a) => ({
        id: a.id,
        action: a.action,
        resourceType: a.resourceType,
        resourceId: a.resourceId,
        createdAt: a.createdAt,
      })),
      usageSeries: summaries.map((s) => ({
        date: s.periodStart.toISOString().slice(0, 10),
        usageType: s.usageType,
        quantity: Number(s.quantity),
        estimatedCostCents: s.estimatedCostCents,
      })),
      recentInvoices: invoices,
    };
  }
}
