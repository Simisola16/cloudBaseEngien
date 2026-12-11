import { Body, Controller, Delete, Get, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { generateApiKey } from '@cloudbase/auth';
import { API_KEY_SCOPES } from '@cloudbase/shared';
import { CurrentAuth, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../common/errors';

@ApiTags('API Keys')
@ApiBearerAuth()
@Controller('api-keys')
export class ApiKeysController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequireOrg()
  @RequirePermissions('api-keys:read')
  async list(@CurrentAuth() auth: AuthContext) {
    const keys = await this.prisma.apiKey.findMany({
      where: { organizationId: auth.organizationId! },
      include: { createdBy: { select: { name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return keys.map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      scopes: k.scopes,
      lastUsedAt: k.lastUsedAt,
      expiresAt: k.expiresAt,
      revokedAt: k.revokedAt,
      createdAt: k.createdAt,
      createdBy: k.createdBy.name,
    }));
  }

  @Post()
  @RequireOrg()
  @RequirePermissions('api-keys:write')
  async create(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { name: string; scopes: string[]; expiresInDays?: number },
    @Req() req: AuthedRequest,
  ) {
    const name = body?.name?.trim();
    if (!name || name.length > 80) {
      throw new AppError('VALIDATION_FAILED', 'API key name must be 1-80 characters.', HttpStatus.BAD_REQUEST);
    }
    const scopes = Array.isArray(body?.scopes) ? body.scopes : [];
    const allowedSet = new Set<string>(API_KEY_SCOPES);
    if (scopes.length === 0 || scopes.some((s) => !allowedSet.has(s))) {
      throw new AppError('VALIDATION_FAILED', `Valid scopes are required: ${API_KEY_SCOPES.join(', ')}.`, HttpStatus.BAD_REQUEST);
    }

    const generated = generateApiKey();
    const expiresAt = body.expiresInDays ? new Date(Date.now() + body.expiresInDays * 24 * 60 * 60 * 1000) : null;

    const created = await this.prisma.apiKey.create({
      data: {
        organizationId: auth.organizationId!,
        createdById: auth.userId,
        name,
        prefix: generated.prefix,
        keyHash: generated.keyHash,
        scopes,
        expiresAt,
      },
    });

    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'api_key.created',
      resourceType: 'ApiKey',
      resourceId: created.id,
      metadata: { name, prefix: created.prefix, scopes },
      ipAddress: req.ip,
      requestId: req.requestId,
    });

    // Secret is returned ONCE at initial creation and never retrievable again.
    return {
      key: {
        id: created.id,
        name: created.name,
        prefix: created.prefix,
        scopes: created.scopes,
        expiresAt: created.expiresAt,
        createdAt: created.createdAt,
      },
      secret: generated.rawKey,
    };
  }

  @Delete(':id')
  @RequireOrg()
  @RequirePermissions('api-keys:write')
  async revoke(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Req() req: AuthedRequest) {
    const key = await this.prisma.apiKey.findFirst({ where: { id, organizationId: auth.organizationId! } });
    if (!key) throw new AppError('NOT_FOUND', 'API key not found.', HttpStatus.NOT_FOUND);
    await this.prisma.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: auth.organizationId!,
      action: 'api_key.revoked',
      resourceType: 'ApiKey',
      resourceId: key.id,
      metadata: { prefix: key.prefix },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { revoked: true };
  }
}
