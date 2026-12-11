import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { buildPaginationMeta, normalizePagination } from '@cloudbase/shared';
import { CurrentAuth, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { ProviderRuntimeService } from '../common/provider-runtime.service';
import { ProvisioningService } from '../provisioning/provisioning.service';
import { AppError } from '../common/errors';
import { paginated } from '../common/envelope';

@ApiTags('Backups')
@ApiBearerAuth()
@Controller()
export class BackupsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: ProviderRuntimeService,
    private readonly provisioning: ProvisioningService,
  ) {}

  private serialize(b: {
    id: string;
    instanceId: string;
    type: string;
    status: string;
    sizeBytes: bigint | null;
    startedAt: Date | null;
    completedAt: Date | null;
    expiresAt: Date | null;
    failureReason: string | null;
    createdAt: Date;
    instance?: { name: string };
  }) {
    return {
      id: b.id,
      instanceId: b.instanceId,
      instanceName: b.instance?.name ?? null,
      type: b.type,
      status: b.status,
      sizeBytes: b.sizeBytes !== null ? Number(b.sizeBytes) : null,
      startedAt: b.startedAt,
      completedAt: b.completedAt,
      expiresAt: b.expiresAt,
      failureReason: b.failureReason,
      createdAt: b.createdAt,
    };
  }

  @Get('backups')
  @RequireOrg()
  @RequirePermissions('backups:read')
  async listOrgBackups(@CurrentAuth() auth: AuthContext, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where = { organizationId: auth.organizationId! };
    const [rows, total] = await Promise.all([
      this.prisma.backup.findMany({
        where,
        include: { instance: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.take,
      }),
      this.prisma.backup.count({ where }),
    ]);
    return paginated(rows.map((b) => this.serialize(b)), buildPaginationMeta(p.page, p.pageSize, total));
  }

  @Get('databases/:id/backups')
  @RequireOrg()
  @RequirePermissions('backups:read')
  async listForInstance(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const instance = await this.prisma.databaseInstance.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
    });
    if (!instance) throw new AppError('NOT_FOUND', 'Database deployment not found.', HttpStatus.NOT_FOUND);
    const rows = await this.prisma.backup.findMany({
      where: { instanceId: instance.id, organizationId: auth.organizationId! },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((b) => this.serialize({ ...b, instance: { name: instance.name } }));
  }

  @Post('databases/:id/backups')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireOrg()
  @RequirePermissions('backups:write')
  async createBackup(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { description?: string },
    @Req() req: AuthedRequest,
  ) {
    const instance = await this.prisma.databaseInstance.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
      include: { provider: true },
    });
    if (!instance) throw new AppError('NOT_FOUND', 'Database deployment not found.', HttpStatus.NOT_FOUND);

    const caps = this.runtime.registry.getCapabilities(instance.provider.code);
    if (!caps.supportsManualBackup) {
      throw new AppError(
        'CAPABILITY_UNSUPPORTED',
        `${instance.provider.name} does not support on-demand backups through this API.`,
        HttpStatus.CONFLICT,
      );
    }

    // Never mark a backup COMPLETED until confirmed by the underlying provider.
    const backup = await this.prisma.backup.create({
      data: {
        organizationId: auth.organizationId!,
        instanceId: instance.id,
        type: 'MANUAL',
        status: 'PENDING',
        requestedById: auth.userId,
        startedAt: new Date(),
      },
    });

    const job = await this.provisioning.enqueueJob({
      organizationId: auth.organizationId!,
      instanceId: instance.id,
      actorId: auth.userId,
      actorType: auth.authType === 'api_key' ? 'API_KEY' : 'USER',
      type: 'BACKUP',
      idempotencyKey: `backup:${backup.id}`,
      payload: { backupId: backup.id, description: body?.description },
      ip: req.ip,
      requestId: req.requestId,
    });

    return { backup: this.serialize({ ...backup, instance: { name: instance.name } }), job };
  }

  @Post('databases/:id/backups/:backupId/restore')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireOrg()
  @RequirePermissions('backups:write')
  async restoreBackup(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Param('backupId') backupId: string,
    @Body() body: { confirmName?: string },
    @Req() req: AuthedRequest,
  ) {
    const instance = await this.prisma.databaseInstance.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
      include: { provider: true },
    });
    if (!instance) throw new AppError('NOT_FOUND', 'Database deployment not found.', HttpStatus.NOT_FOUND);

    const caps = this.runtime.registry.getCapabilities(instance.provider.code);
    if (!caps.supportsBackupRestore) {
      throw new AppError(
        'CAPABILITY_UNSUPPORTED',
        `${instance.provider.name} does not support API-driven backup restores.`,
        HttpStatus.CONFLICT,
      );
    }

    if (body?.confirmName !== instance.name) {
      throw new AppError('VALIDATION_FAILED', `Restoring requires confirmName equal to "${instance.name}".`, HttpStatus.BAD_REQUEST);
    }

    const backup = await this.prisma.backup.findFirst({
      where: { id: backupId, instanceId: instance.id, organizationId: auth.organizationId! },
    });
    if (!backup) throw new AppError('NOT_FOUND', 'Backup not found.', HttpStatus.NOT_FOUND);
    if (backup.status !== 'COMPLETED') {
      throw new AppError('CONFLICT', 'Only provider-confirmed COMPLETED backups can be restored.', HttpStatus.CONFLICT);
    }

    const restore = await this.prisma.backupRestore.create({
      data: {
        backupId: backup.id,
        instanceId: instance.id,
        status: 'PENDING',
        requestedById: auth.userId,
        startedAt: new Date(),
      },
    });

    const job = await this.provisioning.enqueueJob({
      organizationId: auth.organizationId!,
      instanceId: instance.id,
      actorId: auth.userId,
      actorType: auth.authType === 'api_key' ? 'API_KEY' : 'USER',
      type: 'RESTORE',
      idempotencyKey: `restore:${restore.id}`,
      payload: { restoreId: restore.id, backupId: backup.id, providerBackupId: backup.providerBackupId },
      ip: req.ip,
      requestId: req.requestId,
    });

    return { restore, job };
  }

  @Patch('databases/:id/backup-policy')
  @RequireOrg()
  @RequirePermissions('backups:write')
  async updatePolicy(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { retentionDays?: number; schedule?: string | null },
  ) {
    const instance = await this.prisma.databaseInstance.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
    });
    if (!instance) throw new AppError('NOT_FOUND', 'Database deployment not found.', HttpStatus.NOT_FOUND);
    const retentionDays = body.retentionDays !== undefined ? Math.min(365, Math.max(1, Number(body.retentionDays))) : instance.backupRetentionDays;
    const updated = await this.prisma.databaseInstance.update({
      where: { id: instance.id },
      data: {
        backupRetentionDays: retentionDays,
        ...(body.schedule !== undefined ? { backupSchedule: body.schedule } : {}),
      },
    });
    return { backupRetentionDays: updated.backupRetentionDays, backupSchedule: updated.backupSchedule };
  }

  @Get('databases/:id/restores')
  @RequireOrg()
  @RequirePermissions('backups:read')
  async listRestores(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const instance = await this.prisma.databaseInstance.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
    });
    if (!instance) throw new AppError('NOT_FOUND', 'Database deployment not found.', HttpStatus.NOT_FOUND);
    return this.prisma.backupRestore.findMany({
      where: { instanceId: instance.id },
      orderBy: { createdAt: 'desc' },
    });
  }
}
