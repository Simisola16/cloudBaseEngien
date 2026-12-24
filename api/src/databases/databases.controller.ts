import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { randomToken } from '@cloudbase/security';
import { buildPaginationMeta, normalizePagination } from '@cloudbase/shared';
import { CurrentAuth, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { ProviderRuntimeService } from '../common/provider-runtime.service';
import { ProvisioningService } from '../provisioning/provisioning.service';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../common/errors';
import { paginated } from '../common/envelope';

@ApiTags('Databases')
@ApiBearerAuth()
@Controller('databases')
export class DatabasesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly runtime: ProviderRuntimeService,
    private readonly provisioning: ProvisioningService,
    private readonly audit: AuditService,
  ) {}

  private async getTenantInstance(orgId: string, id: string) {
    const instance = await this.prisma.databaseInstance.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      include: { provider: { include: { regions: true } }, plan: true },
    });
    if (!instance) {
      throw new AppError('NOT_FOUND', 'Database deployment not found.', HttpStatus.NOT_FOUND);
    }
    return instance;
  }

  private serialize(instance: {
    id: string;
    name: string;
    engine: string;
    region: string;
    tier: string | null;
    status: string;
    statusMessage: string | null;
    storageGb: number | null;
    host: string | null;
    port: number | null;
    highAvailability: boolean;
    estimatedMonthlyCostCents: number | null;
    createdAt: Date;
    updatedAt: Date;
    provider: { code: string; name: string; regions?: Array<{ code: string; displayName: string }> };
    plan?: { code: string } | null;
  }) {
    const regionDisplayName = instance.provider.regions?.find((r) => r.code === instance.region)?.displayName ?? instance.region;
    return {
      id: instance.id,
      name: instance.name,
      provider: { code: instance.provider.code, name: instance.provider.name },
      engine: instance.engine,
      region: instance.region,
      regionDisplayName,
      tier: instance.tier,
      status: instance.status,
      statusMessage: instance.statusMessage,
      storageGb: instance.storageGb,
      host: instance.host,
      port: instance.port,
      highAvailability: instance.highAvailability,
      plan: instance.plan?.code ?? null,
      estimatedMonthlyCostCents: instance.estimatedMonthlyCostCents,
      createdAt: instance.createdAt,
      updatedAt: instance.updatedAt,
    };
  }

  @Get()
  @RequireOrg()
  @RequirePermissions('databases:read')
  async list(
    @CurrentAuth() auth: AuthContext,
    @Query('status') status?: string,
    @Query('provider') providerCode?: string,
    @Query('engine') engine?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const p = normalizePagination({ page: Number(page), pageSize: Number(pageSize) });
    const where: Record<string, unknown> = {
      organizationId: auth.organizationId!,
      deletedAt: null,
      ...(status ? { status } : {}),
      ...(engine ? { engine } : {}),
      ...(providerCode ? { provider: { code: providerCode } } : {}),
      ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.databaseInstance.findMany({
        where: where as never,
        include: { provider: { include: { regions: true } }, plan: true },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.take,
      }),
      this.prisma.databaseInstance.count({ where: where as never }),
    ]);
    return paginated(rows.map((r) => this.serialize(r)), buildPaginationMeta(p.page, p.pageSize, total));
  }

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireOrg()
  @RequirePermissions('databases:write')
  async create(
    @CurrentAuth() auth: AuthContext,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: AuthedRequest,
  ) {
    const result = await this.provisioning.requestDatabaseProvision({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      actorType: auth.authType === 'api_key' ? 'API_KEY' : 'USER',
      rawInput: body,
      idempotencyKey,
      ip: req.ip,
      requestId: req.requestId,
    });
    return {
      deduplicated: result.deduplicated,
      instance: this.serialize(result.instance as never),
      job: {
        id: result.job.id,
        type: result.job.type,
        status: result.job.status,
        attempts: result.job.attempts,
        maxAttempts: result.job.maxAttempts,
        errorCode: result.job.errorCode,
        errorMessage: result.job.errorMessage,
        createdAt: result.job.createdAt,
        startedAt: result.job.startedAt,
        finishedAt: result.job.finishedAt,
      },
    };
  }

  @Get(':id')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async detail(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    const latestJob = await this.prisma.deploymentJob.findFirst({
      where: { instanceId: instance.id },
      orderBy: { createdAt: 'desc' },
    });
    const capabilities = this.runtime.registry.has(instance.provider.code)
      ? this.runtime.registry.getCapabilities(instance.provider.code)
      : null;
    return {
      ...this.serialize(instance),
      capabilities,
      connectionMetadata: instance.connectionMetadata,
      backupRetentionDays: instance.backupRetentionDays,
      backupSchedule: instance.backupSchedule,
      lastReconciledAt: instance.lastReconciledAt,
      latestJob,
    };
  }

  @Patch(':id')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireOrg()
  @RequirePermissions('databases:write')
  async update(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { tier?: string; storageGb?: number; backupRetentionDays?: number; backupSchedule?: string },
    @Req() req: AuthedRequest,
  ) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    const caps = this.runtime.registry.getCapabilities(instance.provider.code);
    if ((body.tier || body.storageGb) && !caps.supportsUpdate) {
      throw new AppError('CAPABILITY_UNSUPPORTED', `${instance.provider.name} does not support in-place compute/storage updates via API.`, HttpStatus.CONFLICT);
    }
    if (body.backupRetentionDays !== undefined || body.backupSchedule !== undefined) {
      await this.prisma.databaseInstance.update({
        where: { id: instance.id },
        data: {
          ...(body.backupRetentionDays !== undefined ? { backupRetentionDays: body.backupRetentionDays } : {}),
          ...(body.backupSchedule !== undefined ? { backupSchedule: body.backupSchedule } : {}),
        },
      });
    }
    if (!body.tier && !body.storageGb) {
      return { updated: true };
    }
    const job = await this.provisioning.enqueueJob({
      organizationId: auth.organizationId!,
      instanceId: instance.id,
      actorId: auth.userId,
      actorType: auth.authType === 'api_key' ? 'API_KEY' : 'USER',
      type: 'UPDATE',
      idempotencyKey: `update:${instance.id}:${Date.now()}`,
      payload: { tier: body.tier, storageGb: body.storageGb, backupRetentionDays: body.backupRetentionDays },
      ip: req.ip,
      requestId: req.requestId,
    });
    return { job };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireOrg()
  @RequirePermissions('databases:delete')
  async remove(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { confirmName?: string },
    @Req() req: AuthedRequest,
  ) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    if (body?.confirmName !== instance.name) {
      throw new AppError(
        'VALIDATION_FAILED',
        `Destructive action requires confirmName equal to "${instance.name}".`,
        HttpStatus.BAD_REQUEST,
      );
    }
    await this.prisma.databaseInstance.update({
      where: { id: instance.id },
      data: { status: 'DELETING', statusMessage: 'Deletion queued.' },
    });
    const job = await this.provisioning.enqueueJob({
      organizationId: auth.organizationId!,
      instanceId: instance.id,
      actorId: auth.userId,
      actorType: auth.authType === 'api_key' ? 'API_KEY' : 'USER',
      type: 'DELETE',
      idempotencyKey: `delete:${instance.id}`,
      payload: { providerCode: instance.provider.code, providerResourceId: instance.providerResourceId },
      ip: req.ip,
      requestId: req.requestId,
    });
    return { job };
  }

  @Get(':id/connection')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async connection(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Query('includePrivileged') includePrivileged?: string,
  ) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    const wantPrivileged = includePrivileged === 'true';
    if (wantPrivileged && !auth.permissions.has('databases:write')) {
      throw new AppError('FORBIDDEN', 'Privileged connection info requires databases:write permission.', HttpStatus.FORBIDDEN);
    }
    if (instance.providerResourceId) {
      const adapter = await this.runtime.getDatabaseAdapter(instance.provider);
      const regionRow = instance.provider.regions.find((r) => r.code === instance.region);
      const cachedMeta = (instance.connectionMetadata ?? {}) as Record<string, unknown>;
      const info = await adapter
        .getConnectionInfo(
          {
            resourceId: instance.providerResourceId,
            projectId: instance.providerProjectId ?? undefined,
            region: regionRow?.providerRegionCode,
            engine: instance.engine as never,
          },
          { includePrivileged: wantPrivileged },
        )
        .catch(() => ({
          engine: instance.engine,
          host: instance.host ?? undefined,
          port: instance.port ?? undefined,
          database: (cachedMeta.database as string | undefined) ?? undefined,
          username: (cachedMeta.username as string | undefined) ?? undefined,
          uri: (cachedMeta.uri as string | undefined) ?? undefined,
          endpoints: (cachedMeta.endpoints as Record<string, string> | undefined) ?? {},
          notes: (cachedMeta.notes as string[] | undefined) ?? [],
        }));

      if (wantPrivileged && instance.encryptedConnection) {
        const secret = this.appConfig.cipher.decryptJson<{ adminUsername?: string; adminPassword?: string }>(
          instance.encryptedConnection,
        );
        const username = info.username ?? secret.adminUsername;
        const password = secret.adminPassword;
        const uri =
          info.uri && password
            ? info.uri.replace('<PASSWORD>', encodeURIComponent(password))
            : info.uri;
        return { ...info, username, password, uri };
      }

      return info;
    }
    return {
      engine: instance.engine,
      host: instance.host,
      port: instance.port,
      uri: null,
      endpoints: {},
      notes: ['Connection details become available once the provider confirms the deployment is ACTIVE.'],
    };
  }

  @Get(':id/users')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async listUsers(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    const users = await this.prisma.databaseUser.findMany({
      where: { instanceId: instance.id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return users.map((u) => ({
      id: u.id,
      username: u.username,
      roleName: u.roleName,
      status: u.status,
      lastRotatedAt: u.lastRotatedAt,
      createdAt: u.createdAt,
    }));
  }

  @Post(':id/users')
  @RequireOrg()
  @RequirePermissions('databases:write')
  async createUser(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { username: string; roleName?: string },
    @Req() req: AuthedRequest,
  ) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    const caps = this.runtime.registry.getCapabilities(instance.provider.code);
    if (!caps.supportsDatabaseUsers) {
      throw new AppError('CAPABILITY_UNSUPPORTED', `${instance.provider.name} does not support standalone database user management through Cloudbase.`, HttpStatus.CONFLICT);
    }
    const username = body?.username?.trim();
    if (!username || !/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) {
      throw new AppError('VALIDATION_FAILED', 'Username must be 3-40 alphanumeric, dot, underscore or hyphen characters.', HttpStatus.BAD_REQUEST);
    }
    const password = `CbU!${randomToken(18)}7x`;
    const roleName = body.roleName?.trim() || 'readWrite';

    if (instance.providerResourceId) {
      const adapter = await this.runtime.getDatabaseAdapter(instance.provider);
      if (adapter.createDatabaseUser) {
        await adapter.createDatabaseUser(
          { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined },
          { username, password, roles: [{ database: 'admin', role: roleName }] },
        );
      }
    }

    const user = await this.prisma.databaseUser.create({
      data: {
        instanceId: instance.id,
        username,
        roleName,
        encryptedPassword: this.appConfig.cipher.encryptSecret(password),
      },
    });

    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'database.user.created',
      resourceType: 'DatabaseUser',
      resourceId: user.id,
      metadata: { instanceId: instance.id, username, roleName },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    return {
      user: { id: user.id, username: user.username, roleName: user.roleName, status: user.status, createdAt: user.createdAt },
      password,
    };
  }

  @Delete(':id/users/:userId')
  @RequireOrg()
  @RequirePermissions('databases:write')
  async deleteUser(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Param('userId') userId: string) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    const user = await this.prisma.databaseUser.findFirst({ where: { id: userId, instanceId: instance.id, deletedAt: null } });
    if (!user) throw new AppError('NOT_FOUND', 'Database user not found.', HttpStatus.NOT_FOUND);
    if (instance.providerResourceId) {
      const adapter = await this.runtime.getDatabaseAdapter(instance.provider);
      if (adapter.deleteDatabaseUser) {
        await adapter.deleteDatabaseUser(
          { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined },
          user.username,
        );
      }
    }
    await this.prisma.databaseUser.update({ where: { id: user.id }, data: { status: 'DELETED', deletedAt: new Date() } });
    return { deleted: true };
  }

  @Post(':id/credentials/rotate')
  @RequireOrg()
  @RequirePermissions('databases:write')
  async rotateCredentials(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { username?: string },
    @Req() req: AuthedRequest,
  ) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    const caps = this.runtime.registry.getCapabilities(instance.provider.code);
    if (!caps.supportsCredentialRotation) {
      throw new AppError('CAPABILITY_UNSUPPORTED', `${instance.provider.name} does not support credential rotation via API.`, HttpStatus.CONFLICT);
    }
    const newPassword = `DoR!${randomToken(18)}4k`;
    const existingSecret = instance.encryptedConnection
      ? this.appConfig.cipher.decryptJson<{ adminUsername?: string; adminPassword?: string }>(instance.encryptedConnection)
      : {};
    const targetUsername = body?.username?.trim() || existingSecret.adminUsername || 'orbit_admin';

    if (body?.username) {
      const dbUser = await this.prisma.databaseUser.findFirst({
        where: { instanceId: instance.id, username: targetUsername, deletedAt: null },
      });
      if (!dbUser) throw new AppError('NOT_FOUND', `Database user "${targetUsername}" not found.`, HttpStatus.NOT_FOUND);
      if (instance.providerResourceId) {
        const adapter = await this.runtime.getDatabaseAdapter(instance.provider);
        if (adapter.rotateDatabaseUserPassword) {
          await adapter.rotateDatabaseUserPassword(
            { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined },
            targetUsername,
            newPassword,
          );
        }
      }
      await this.prisma.databaseUser.update({
        where: { id: dbUser.id },
        data: { encryptedPassword: this.appConfig.cipher.encryptSecret(newPassword), lastRotatedAt: new Date() },
      });
    } else {
      if (instance.providerResourceId) {
        const adapter = await this.runtime.getDatabaseAdapter(instance.provider);
        if (adapter.rotateDatabaseUserPassword) {
          await adapter.rotateDatabaseUserPassword(
            { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined },
            targetUsername,
            newPassword,
          );
        }
      }
      await this.prisma.databaseInstance.update({
        where: { id: instance.id },
        data: {
          encryptedConnection: this.appConfig.cipher.encryptJson({ adminUsername: targetUsername, adminPassword: newPassword }),
        },
      });
    }

    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'database.credentials.rotated',
      resourceType: 'DatabaseInstance',
      resourceId: instance.id,
      metadata: { username: targetUsername },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    return { username: targetUsername, password: newPassword };
  }

  @Put(':id/network-access')
  @RequireOrg()
  @RequirePermissions('databases:write')
  async updateNetworkAccess(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { rules: Array<{ cidr: string; comment?: string }> },
    @Req() req: AuthedRequest,
  ) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    const caps = this.runtime.registry.getCapabilities(instance.provider.code);
    if (!caps.supportsNetworkAccessRules) {
      throw new AppError('CAPABILITY_UNSUPPORTED', `${instance.provider.name} does not expose network access lists through this API.`, HttpStatus.CONFLICT);
    }
    const rules = Array.isArray(body?.rules) ? body.rules : [];
    if (instance.providerResourceId) {
      const adapter = await this.runtime.getDatabaseAdapter(instance.provider);
      if (adapter.configureNetworkAccess) {
        await adapter.configureNetworkAccess(
          { resourceId: instance.providerResourceId, projectId: instance.providerProjectId ?? undefined },
          rules,
        );
      }
    }
    await this.prisma.databaseInstance.update({
      where: { id: instance.id },
      data: { connectionMetadata: { ...(instance.connectionMetadata as Record<string, unknown>), networkAccessRules: rules } as never },
    });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'database.network_access.updated',
      resourceType: 'DatabaseInstance',
      resourceId: instance.id,
      metadata: { ruleCount: rules.length },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { rules };
  }

  @Get(':id/metrics')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async metrics(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    if (!instance.providerResourceId || instance.status !== 'ACTIVE') {
      return {
        collectedAt: new Date().toISOString(),
        source: instance.provider.code,
        metrics: [],
        note: 'Live provider metrics become available once the deployment is ACTIVE.',
      };
    }
    const adapter = await this.runtime.getDatabaseAdapter(instance.provider);
    const regionRow = instance.provider.regions.find((r) => r.code === instance.region);
    return adapter.getMetrics({
      resourceId: instance.providerResourceId,
      projectId: instance.providerProjectId ?? undefined,
      region: regionRow?.providerRegionCode,
    });
  }

  @Get(':id/jobs')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async jobs(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const instance = await this.getTenantInstance(auth.organizationId!, id);
    return this.prisma.deploymentJob.findMany({
      where: { instanceId: instance.id },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
  }
}
