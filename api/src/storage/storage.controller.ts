import { Body, Controller, Delete, Get, HttpStatus, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ProviderCode, RESOURCE_NAME_PATTERN, type PlanEntitlements } from '@cloudbase/shared';
import { CurrentAuth, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { ProviderRuntimeService } from '../common/provider-runtime.service';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../common/errors';

@ApiTags('Storage')
@ApiBearerAuth()
@Controller('storage')
export class StorageController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: ProviderRuntimeService,
    private readonly audit: AuditService,
  ) {}

  private async getR2Provider() {
    const provider = await this.prisma.provider.findUnique({ where: { code: ProviderCode.CLOUDFLARE_R2 } });
    if (!provider) {
      throw new AppError('PROVIDER_UNCONFIGURED', 'Cloudflare R2 provider is not registered.', HttpStatus.CONFLICT);
    }
    return provider;
  }

  @Get('summary')
  @RequireOrg()
  @RequirePermissions('storage:read')
  async summary(@CurrentAuth() auth: AuthContext) {
    const provider = await this.prisma.provider.findUnique({ where: { code: ProviderCode.CLOUDFLARE_R2 } });
    const availability = provider ? await this.runtime.computeAvailability(provider) : 'AWAITING_CREDENTIALS';
    const [buckets, sub] = await Promise.all([
      this.prisma.storageBucket.findMany({ where: { organizationId: auth.organizationId!, deletedAt: null } }),
      this.prisma.subscription.findFirst({
        where: { organizationId: auth.organizationId!, status: { in: ['ACTIVE', 'TRIALING'] } },
        include: { plan: true },
      }),
    ]);
    const objectCount = buckets.reduce((acc, b) => acc + b.objectCount, 0);
    const sizeBytes = buckets.reduce((acc, b) => acc + Number(b.sizeBytes), 0);
    const includedStorageGb = sub ? (sub.plan.entitlements as unknown as PlanEntitlements).includedStorageGb : 0;
    return {
      providerAvailable: availability === 'AVAILABLE',
      providerAvailability: availability,
      bucketCount: buckets.length,
      objectCount,
      sizeBytes,
      includedStorageGb,
    };
  }

  @Get('buckets')
  @RequireOrg()
  @RequirePermissions('storage:read')
  async listBuckets(@CurrentAuth() auth: AuthContext) {
    const rows = await this.prisma.storageBucket.findMany({
      where: { organizationId: auth.organizationId!, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((b) => ({
      id: b.id,
      name: b.name,
      region: b.region,
      access: b.access,
      objectCount: b.objectCount,
      sizeBytes: Number(b.sizeBytes),
      lastUsageSyncAt: b.lastUsageSyncAt,
      createdAt: b.createdAt,
    }));
  }

  @Post('buckets')
  @RequireOrg()
  @RequirePermissions('storage:write')
  async createBucket(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { name: string; region?: string; access?: 'PRIVATE' | 'PUBLIC_READ' },
    @Req() req: AuthedRequest,
  ) {
    const name = body?.name?.trim().toLowerCase();
    if (!name || !RESOURCE_NAME_PATTERN.test(name)) {
      throw new AppError('VALIDATION_FAILED', 'Bucket name must be 3-40 lowercase letters, numbers, and hyphens.', HttpStatus.BAD_REQUEST);
    }
    const provider = await this.getR2Provider();
    const adapter = await this.runtime.getStorageAdapter(provider);
    const providerBucketName = `cb-${auth.organizationId!.slice(-8).toLowerCase()}-${name}`.slice(0, 63);
    await adapter.createBucket(providerBucketName, { locationHint: body.region });

    const bucket = await this.prisma.storageBucket.create({
      data: {
        organizationId: auth.organizationId!,
        providerId: provider.id,
        createdById: auth.userId,
        name,
        providerBucketName,
        region: body.region ?? 'auto',
        access: body.access === 'PUBLIC_READ' ? 'PUBLIC_READ' : 'PRIVATE',
      },
    });

    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'storage.bucket.created',
      resourceType: 'StorageBucket',
      resourceId: bucket.id,
      metadata: { name, region: bucket.region },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    return {
      id: bucket.id,
      name: bucket.name,
      region: bucket.region,
      access: bucket.access,
      objectCount: 0,
      sizeBytes: 0,
      createdAt: bucket.createdAt,
    };
  }

  @Patch('buckets/:id')
  @RequireOrg()
  @RequirePermissions('storage:write')
  async updateBucket(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { access: 'PRIVATE' | 'PUBLIC_READ' },
  ) {
    const bucket = await this.prisma.storageBucket.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
    });
    if (!bucket) throw new AppError('NOT_FOUND', 'Storage bucket not found.', HttpStatus.NOT_FOUND);
    const updated = await this.prisma.storageBucket.update({
      where: { id: bucket.id },
      data: { access: body.access === 'PUBLIC_READ' ? 'PUBLIC_READ' : 'PRIVATE' },
    });
    return { id: updated.id, name: updated.name, access: updated.access };
  }

  @Delete('buckets/:id')
  @RequireOrg()
  @RequirePermissions('storage:write')
  async deleteBucket(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { confirmName?: string },
    @Req() req: AuthedRequest,
  ) {
    const bucket = await this.prisma.storageBucket.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
      include: { provider: true },
    });
    if (!bucket) throw new AppError('NOT_FOUND', 'Storage bucket not found.', HttpStatus.NOT_FOUND);
    if (body?.confirmName !== bucket.name) {
      throw new AppError('VALIDATION_FAILED', `Deleting bucket requires confirmName equal to "${bucket.name}".`, HttpStatus.BAD_REQUEST);
    }
    const adapter = await this.runtime.getStorageAdapter(bucket.provider);
    await adapter.deleteBucket(bucket.providerBucketName);
    await this.prisma.storageBucket.update({ where: { id: bucket.id }, data: { deletedAt: new Date() } });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'storage.bucket.deleted',
      resourceType: 'StorageBucket',
      resourceId: bucket.id,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { deleted: true };
  }

  @Get('buckets/:id/objects')
  @RequireOrg()
  @RequirePermissions('storage:read')
  async listObjects(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Query('prefix') prefix?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const bucket = await this.prisma.storageBucket.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
      include: { provider: true },
    });
    if (!bucket) throw new AppError('NOT_FOUND', 'Storage bucket not found.', HttpStatus.NOT_FOUND);
    const adapter = await this.runtime.getStorageAdapter(bucket.provider);
    return adapter.listObjects(bucket.providerBucketName, { prefix, cursor, limit: limit ? Number(limit) : 100 });
  }

  @Post('buckets/:id/upload-url')
  @RequireOrg()
  @RequirePermissions('storage:write')
  async uploadUrl(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { key: string; contentType?: string },
  ) {
    if (!body?.key) throw new AppError('VALIDATION_FAILED', 'Object key is required.', HttpStatus.BAD_REQUEST);
    const bucket = await this.prisma.storageBucket.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
      include: { provider: true },
    });
    if (!bucket) throw new AppError('NOT_FOUND', 'Storage bucket not found.', HttpStatus.NOT_FOUND);
    const adapter = await this.runtime.getStorageAdapter(bucket.provider);
    const url = await adapter.getUploadUrl(bucket.providerBucketName, body.key, { contentType: body.contentType, expiresInSeconds: 900 });
    return { url, method: 'PUT', expiresIn: 900 };
  }

  @Post('buckets/:id/download-url')
  @RequireOrg()
  @RequirePermissions('storage:read')
  async downloadUrl(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: { key: string }) {
    if (!body?.key) throw new AppError('VALIDATION_FAILED', 'Object key is required.', HttpStatus.BAD_REQUEST);
    const bucket = await this.prisma.storageBucket.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
      include: { provider: true },
    });
    if (!bucket) throw new AppError('NOT_FOUND', 'Storage bucket not found.', HttpStatus.NOT_FOUND);
    const adapter = await this.runtime.getStorageAdapter(bucket.provider);
    const url = await adapter.getDownloadUrl(bucket.providerBucketName, body.key, { expiresInSeconds: 900 });
    return { url, expiresIn: 900 };
  }

  @Delete('buckets/:id/objects')
  @RequireOrg()
  @RequirePermissions('storage:write')
  async deleteObject(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Body() body: { key: string }) {
    if (!body?.key) throw new AppError('VALIDATION_FAILED', 'Object key is required.', HttpStatus.BAD_REQUEST);
    const bucket = await this.prisma.storageBucket.findFirst({
      where: { id, organizationId: auth.organizationId!, deletedAt: null },
      include: { provider: true },
    });
    if (!bucket) throw new AppError('NOT_FOUND', 'Storage bucket not found.', HttpStatus.NOT_FOUND);
    const adapter = await this.runtime.getStorageAdapter(bucket.provider);
    await adapter.deleteObject(bucket.providerBucketName, body.key);
    return { deleted: true };
  }
}
