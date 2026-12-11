import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { buildPaginationMeta, normalizePagination } from '@cloudbase/shared';
import { CurrentAuth, RequireOrg, RequirePermissions, type AuthContext } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { paginated } from '../common/envelope';

@ApiTags('Audit')
@ApiBearerAuth()
@Controller('audit-logs')
export class AuditController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @RequireOrg()
  @RequirePermissions('team:write')
  async list(
    @CurrentAuth() auth: AuthContext,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('action') action?: string,
  ) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where = {
      organizationId: auth.organizationId!,
      ...(action ? { action: { contains: action, mode: 'insensitive' as const } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: p.skip, take: p.take }),
      this.prisma.auditLog.count({ where }),
    ]);
    return paginated(rows, buildPaginationMeta(p.page, p.pageSize, total));
  }
}
