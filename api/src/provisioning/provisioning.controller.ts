import { Controller, Get, HttpStatus, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { buildPaginationMeta, normalizePagination } from '@cloudbase/shared';
import { CurrentAuth, RequireOrg, RequirePermissions, type AuthContext } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AppError } from '../common/errors';
import { paginated } from '../common/envelope';

@ApiTags('Provisioning')
@ApiBearerAuth()
@Controller('provisioning')
export class ProvisioningController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('jobs')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async listJobs(
    @CurrentAuth() auth: AuthContext,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where = {
      organizationId: auth.organizationId!,
      ...(status ? { status: status as never } : {}),
    };
    const [jobs, total] = await Promise.all([
      this.prisma.deploymentJob.findMany({
        where,
        include: { instance: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.take,
      }),
      this.prisma.deploymentJob.count({ where }),
    ]);
    return paginated(
      jobs.map((j) => ({
        id: j.id,
        type: j.type,
        status: j.status,
        attempts: j.attempts,
        maxAttempts: j.maxAttempts,
        errorCode: j.errorCode,
        errorMessage: j.errorMessage,
        instanceId: j.instanceId,
        instanceName: j.instance?.name ?? null,
        createdAt: j.createdAt,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
      })),
      buildPaginationMeta(p.page, p.pageSize, total),
    );
  }

  @Get('jobs/:id')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async getJob(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const job = await this.prisma.deploymentJob.findFirst({
      where: { id, organizationId: auth.organizationId! },
      include: { events: { orderBy: { createdAt: 'asc' } } },
    });
    if (!job) throw new AppError('NOT_FOUND', 'Provisioning job not found.', HttpStatus.NOT_FOUND);
    return job;
  }
}
