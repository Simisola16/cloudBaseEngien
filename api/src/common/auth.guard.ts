import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import {
  apiKeyPrefixOf,
  effectivePermissions,
  verifyAccessToken,
  verifyApiKeyHash,
  type Permission,
} from '@cloudbase/auth';
import type { OrganizationRole, UserRole } from '@cloudbase/shared';
import { PrismaService } from './prisma.service';
import { AppConfigService } from './config.service';
import { AppError } from './errors';

export const IS_PUBLIC_KEY = 'cb:isPublic';
export const REQUIRED_PERMISSIONS_KEY = 'cb:permissions';
export const REQUIRED_ROLES_KEY = 'cb:roles';
export const REQUIRE_ORG_KEY = 'cb:requireOrg';

export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
export const RequirePermissions = (...permissions: Permission[]) => SetMetadata(REQUIRED_PERMISSIONS_KEY, permissions);
export const RequireRoles = (...roles: UserRole[]) => SetMetadata(REQUIRED_ROLES_KEY, roles);
export const RequireOrg = () => SetMetadata(REQUIRE_ORG_KEY, true);

export interface AuthContext {
  authType: 'session' | 'api_key';
  userId: string;
  email: string;
  name: string;
  platformRole: UserRole;
  sessionId?: string;
  /** Admin userId when acting via an audited impersonation token. */
  impersonatedBy?: string;
  apiKeyId?: string;
  apiKeyOrgId?: string;
  apiKeyScopes?: string[];
  /** Active organization bound to this request when RequireOrg or org header is present. */
  organizationId?: string;
  orgRole?: OrganizationRole | null;
  permissions: Set<Permission>;
}

export interface AuthedRequest extends Request {
  requestId?: string;
  auth?: AuthContext;
  rawBody?: Buffer;
}

export const CurrentAuth = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthContext => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.auth) throw new AppError('UNAUTHENTICATED', 'Authentication is required.', HttpStatus.UNAUTHORIZED);
  return req.auth;
});

@Injectable()
export class DualAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const apiKeyHeader = req.header('x-api-key');
    const authHeader = req.header('authorization');

    let auth: AuthContext;

    if (apiKeyHeader) {
      auth = await this.authenticateApiKey(apiKeyHeader, req.ip);
    } else if (authHeader?.startsWith('Bearer ')) {
      auth = await this.authenticateBearer(authHeader.slice(7).trim());
    } else {
      throw new AppError('UNAUTHENTICATED', 'Missing authentication credentials.', HttpStatus.UNAUTHORIZED);
    }

    // Tenant resolution when RequireOrg or X-Organization-Id is present
    const requireOrg = this.reflector.getAllAndOverride<boolean>(REQUIRE_ORG_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const headerOrgId = req.header('x-organization-id') || undefined;

    if (auth.authType === 'api_key') {
      if (headerOrgId && headerOrgId !== auth.apiKeyOrgId) {
        throw new AppError('FORBIDDEN', 'API key cannot access a different organization.', HttpStatus.FORBIDDEN);
      }
      auth.organizationId = auth.apiKeyOrgId;
    } else if (headerOrgId || requireOrg) {
      if (!headerOrgId) {
        // Default to the user's first organization membership if none provided
        const first = await this.prisma.organizationMember.findFirst({
          where: { userId: auth.userId, organization: { deletedAt: null } },
          orderBy: { createdAt: 'asc' },
        });
        if (!first) {
          throw new AppError('FORBIDDEN', 'Organization context (X-Organization-Id) is required.', HttpStatus.FORBIDDEN);
        }
        auth.organizationId = first.organizationId;
        auth.orgRole = first.role as OrganizationRole;
        auth.permissions = effectivePermissions(auth.platformRole, auth.orgRole);
      } else {
        const membership = await this.prisma.organizationMember.findUnique({
          where: { organizationId_userId: { organizationId: headerOrgId, userId: auth.userId } },
          include: { organization: true },
        });
        if (!membership || membership.organization.deletedAt) {
          if (requireOrg) {
            throw new AppError('FORBIDDEN', 'You do not have access to this organization.', HttpStatus.FORBIDDEN);
          }
          // Non-org endpoints (e.g. /auth/me, /auth/sessions, /notifications, /admin/*)
          // ignore stale X-Organization-Id headers from a previous browser account.
        } else if (membership.organization.status === 'SUSPENDED') {
          if (requireOrg) {
            throw new AppError('ACCOUNT_SUSPENDED', 'This organization is currently suspended.', HttpStatus.FORBIDDEN);
          }
        } else {
          auth.organizationId = membership.organizationId;
          auth.orgRole = membership.role as OrganizationRole;
          auth.permissions = effectivePermissions(auth.platformRole, auth.orgRole);
        }
      }
    }

    // Enforce @RequireRoles
    const requiredRoles = this.reflector.getAllAndOverride<UserRole[]>(REQUIRED_ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requiredRoles?.length) {
      if (auth.authType === 'api_key') {
        throw new AppError('FORBIDDEN', 'API keys cannot access role-restricted administrative routes.', HttpStatus.FORBIDDEN);
      }
      if (!requiredRoles.includes(auth.platformRole)) {
        throw new AppError('FORBIDDEN', 'Insufficient platform role permissions.', HttpStatus.FORBIDDEN);
      }
    }

    // Enforce @RequirePermissions
    const requiredPerms = this.reflector.getAllAndOverride<Permission[]>(REQUIRED_PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requiredPerms?.length) {
      for (const perm of requiredPerms) {
        if (!auth.permissions.has(perm)) {
          throw new AppError('FORBIDDEN', `Missing required permission: ${perm}`, HttpStatus.FORBIDDEN);
        }
      }
    }

    req.auth = auth;
    return true;
  }

  private async authenticateBearer(token: string): Promise<AuthContext> {
    let claims;
    try {
      claims = verifyAccessToken(token, this.appConfig.config.authSecret);
    } catch {
      throw new AppError('UNAUTHENTICATED', 'Invalid or expired access token.', HttpStatus.UNAUTHORIZED);
    }
    const [session, user] = await Promise.all([
      this.prisma.session.findUnique({ where: { id: claims.sid } }),
      this.prisma.user.findUnique({ where: { id: claims.sub } }),
    ]);
    if (!session || session.revokedAt || session.expiresAt < new Date()) {
      throw new AppError('UNAUTHENTICATED', 'Session is expired or revoked.', HttpStatus.UNAUTHORIZED);
    }

    if (claims.impBy) {
      if (session.userId !== claims.impBy) {
        throw new AppError('UNAUTHENTICATED', 'Impersonation session is no longer valid.', HttpStatus.UNAUTHORIZED);
      }
      const adminActor = await this.prisma.user.findUnique({
        where: { id: claims.impBy },
        select: { id: true, role: true, status: true, deletedAt: true },
      });
      if (
        !adminActor ||
        adminActor.deletedAt ||
        adminActor.status === 'SUSPENDED' ||
        (adminActor.role !== 'SUPER_ADMIN' && adminActor.role !== 'PLATFORM_ADMIN')
      ) {
        throw new AppError('UNAUTHENTICATED', 'Impersonation authority has been revoked.', HttpStatus.UNAUTHORIZED);
      }
    } else if (session.userId !== claims.sub) {
      throw new AppError('UNAUTHENTICATED', 'Session does not match token subject.', HttpStatus.UNAUTHORIZED);
    }

    if (!user || user.deletedAt) {
      throw new AppError('UNAUTHENTICATED', 'User account not found.', HttpStatus.UNAUTHORIZED);
    }
    if (user.status === 'SUSPENDED') {
      throw new AppError('ACCOUNT_SUSPENDED', user.suspendedReason || 'Your account has been suspended.', HttpStatus.FORBIDDEN);
    }
    return {
      authType: 'session',
      userId: user.id,
      email: user.email,
      name: user.name,
      platformRole: user.role as UserRole,
      sessionId: session.id,
      ...(claims.impBy ? { impersonatedBy: claims.impBy } : {}),
      permissions: effectivePermissions(user.role as UserRole, null),
    };
  }

  private async authenticateApiKey(rawKey: string, ip?: string): Promise<AuthContext> {
    const prefix = apiKeyPrefixOf(rawKey);
    if (!prefix) {
      throw new AppError('UNAUTHENTICATED', 'Invalid API key format.', HttpStatus.UNAUTHORIZED);
    }
    const keyRow = await this.prisma.apiKey.findUnique({
      where: { prefix },
      include: { createdBy: true, organization: true },
    });
    if (!keyRow || keyRow.revokedAt || (keyRow.expiresAt && keyRow.expiresAt < new Date())) {
      throw new AppError('UNAUTHENTICATED', 'API key is invalid, revoked, or expired.', HttpStatus.UNAUTHORIZED);
    }
    if (!verifyApiKeyHash(rawKey, keyRow.keyHash)) {
      throw new AppError('UNAUTHENTICATED', 'API key verification failed.', HttpStatus.UNAUTHORIZED);
    }
    if (keyRow.organization.deletedAt || keyRow.organization.status === 'SUSPENDED') {
      throw new AppError('ACCOUNT_SUSPENDED', 'Organization associated with this API key is suspended.', HttpStatus.FORBIDDEN);
    }
    // Fire-and-forget lastUsedAt update
    this.prisma.apiKey
      .update({ where: { id: keyRow.id }, data: { lastUsedAt: new Date(), lastUsedIp: ip ?? null } })
      .catch(() => {});

    return {
      authType: 'api_key',
      userId: keyRow.createdById,
      email: keyRow.createdBy.email,
      name: keyRow.createdBy.name,
      platformRole: 'CUSTOMER',
      apiKeyId: keyRow.id,
      apiKeyOrgId: keyRow.organizationId,
      apiKeyScopes: keyRow.scopes,
      organizationId: keyRow.organizationId,
      permissions: new Set<Permission>(keyRow.scopes as Permission[]),
    };
  }
}
