import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentAuth, Public, RequireOrg, RequirePermissions, type AuthContext } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { QueueService } from '../common/queue.service';
import { ProviderRuntimeService } from '../common/provider-runtime.service';

@ApiTags('Monitoring & Status')
@Controller()
export class MonitoringController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly runtime: ProviderRuntimeService,
  ) {}

  @Public()
  @Get('health')
  async health() {
    let dbOk = true;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      dbOk = false;
    }
    const redis = await this.queue.checkHealth();
    return {
      status: dbOk && redis.status !== 'down' ? 'ok' : 'degraded',
      checks: { database: dbOk ? 'up' : 'down', redis: redis.status },
      version: '0.1.0',
      time: new Date().toISOString(),
    };
  }

  @Public()
  @Get('monitoring/status')
  async publicStatus() {
    let dbStatus: 'OPERATIONAL' | 'MAJOR_OUTAGE' = 'OPERATIONAL';
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      dbStatus = 'MAJOR_OUTAGE';
    }
    const redis = await this.queue.checkHealth();
    const [providers, incidents] = await Promise.all([
      this.prisma.provider.findMany({ where: { isEnabled: true }, orderBy: { name: 'asc' } }),
      this.prisma.statusIncident.findMany({ orderBy: { startedAt: 'desc' }, take: 25 }),
    ]);

    const providerComponents = await Promise.all(
      providers.map(async (p) => {
        const avail = await this.runtime.computeAvailability(p);
        const status =
          avail === 'AWAITING_CREDENTIALS'
            ? 'NOT_CONFIGURED'
            : p.healthStatus === 'HEALTHY'
              ? 'OPERATIONAL'
              : p.healthStatus === 'DEGRADED'
                ? 'DEGRADED_PERFORMANCE'
                : p.healthStatus === 'OUTAGE'
                  ? 'MAJOR_OUTAGE'
                  : avail === 'AVAILABLE'
                    ? 'OPERATIONAL'
                    : 'NOT_CONFIGURED';
        return {
          key: `provider:${p.code}`,
          name: `${p.name} Integration`,
          status,
          message:
            avail === 'AWAITING_CREDENTIALS'
              ? 'Awaiting administrator credentials'
              : p.lastHealthError ?? undefined,
          lastCheckedAt: p.lastHealthCheckAt,
        };
      }),
    );

    const components = [
      { key: 'api', name: 'Database Orbit Control Plane API', status: 'OPERATIONAL', lastCheckedAt: new Date().toISOString() },
      { key: 'database', name: 'Control Plane Database', status: dbStatus, lastCheckedAt: new Date().toISOString() },
      {
        key: 'queue',
        name: 'Provisioning Queue & Workers',
        status: redis.status === 'up' ? 'OPERATIONAL' : redis.status === 'unconfigured' ? 'NOT_CONFIGURED' : 'DEGRADED_PERFORMANCE',
        message: redis.detail,
        lastCheckedAt: new Date().toISOString(),
      },
      ...providerComponents,
    ];

    const activeIncidents = incidents.filter((i) => i.status !== 'RESOLVED' && !i.isScheduled);
    const scheduledMaintenance = incidents.filter((i) => i.isScheduled && i.status !== 'RESOLVED');
    const recentlyResolved = incidents.filter((i) => i.status === 'RESOLVED').slice(0, 10);

    let overall = 'OPERATIONAL';
    if (dbStatus === 'MAJOR_OUTAGE' || activeIncidents.some((i) => i.impact === 'MAJOR_OUTAGE')) {
      overall = 'MAJOR_OUTAGE';
    } else if (activeIncidents.some((i) => i.impact === 'PARTIAL_OUTAGE')) {
      overall = 'PARTIAL_OUTAGE';
    } else if (activeIncidents.length > 0 || redis.status === 'down') {
      overall = 'DEGRADED_PERFORMANCE';
    }

    return {
      overall,
      checkedAt: new Date().toISOString(),
      components,
      incidents: activeIncidents,
      scheduledMaintenance,
      recentlyResolved,
    };
  }

  @ApiBearerAuth()
  @Get('monitoring/deployments')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async deploymentHealth(@CurrentAuth() auth: AuthContext) {
    const instances = await this.prisma.databaseInstance.findMany({
      where: { organizationId: auth.organizationId!, deletedAt: null },
      include: { provider: { select: { code: true, name: true, healthStatus: true } } },
      orderBy: { updatedAt: 'desc' },
    });
    return instances.map((i) => ({
      id: i.id,
      name: i.name,
      engine: i.engine,
      region: i.region,
      provider: i.provider.name,
      providerCode: i.provider.code,
      providerHealth: i.provider.healthStatus,
      status: i.status,
      statusMessage: i.statusMessage,
      lastReconciledAt: i.lastReconciledAt,
    }));
  }

  @ApiBearerAuth()
  @Get('monitoring/queues')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async queueSummary(@CurrentAuth() auth: AuthContext) {
    const jobs = await this.prisma.deploymentJob.findMany({
      where: { organizationId: auth.organizationId! },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const byStatus: Record<string, number> = {};
    for (const j of jobs) byStatus[j.status] = (byStatus[j.status] ?? 0) + 1;
    const recentFailures = jobs.filter((j) => j.status === 'FAILED').slice(0, 10);
    return { byStatus, recentFailures };
  }

  @Public()
  @Get('announcements')
  async activeAnnouncements() {
    const now = new Date();
    return this.prisma.announcement.findMany({
      where: {
        isActive: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { publishedAt: 'desc' },
      take: 10,
    });
  }
}
