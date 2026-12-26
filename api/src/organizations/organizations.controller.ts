import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { assignableOrgRoles, generateOpaqueToken, hashOpaqueToken, hashPassword, signAccessToken } from '@cloudbase/auth';
import { OrganizationRole, passwordSchema, slugify } from '@cloudbase/shared';
import { sanitizePlainText } from '@cloudbase/security';
import { CurrentAuth, Public, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { extractClientIp } from '../common/client-ip';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AppError } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import { EmailService } from '../notifications/email.service';

@ApiTags('Organizations')
@ApiBearerAuth()
@Controller()
export class OrganizationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
    private readonly emailService: EmailService,
  ) {}

  private async requireMembership(userId: string, orgId: string) {
    const member = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId } },
      include: { organization: true },
    });
    if (!member || member.organization.deletedAt) {
      throw new AppError('FORBIDDEN', 'You do not have access to this organization.', HttpStatus.FORBIDDEN);
    }
    return member;
  }

  @Get('organizations')
  async list(@CurrentAuth() auth: AuthContext) {
    const rows = await this.prisma.organizationMember.findMany({
      where: { userId: auth.userId, organization: { deletedAt: null } },
      include: { organization: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((m) => ({
      id: m.organization.id,
      name: m.organization.name,
      slug: m.organization.slug,
      role: m.role,
      isPersonal: m.organization.isPersonal,
      status: m.organization.status,
      monthlyBudgetCents: m.organization.monthlyBudgetCents,
      budgetAlertThresholdPercent: m.organization.budgetAlertThresholdPercent,
      createdAt: m.organization.createdAt,
    }));
  }

  @Post('organizations')
  async create(@CurrentAuth() auth: AuthContext, @Body() body: { name: string }, @Req() req: AuthedRequest) {
    const name = body?.name?.trim();
    if (!name || name.length < 2 || name.length > 80) {
      throw new AppError('VALIDATION_FAILED', 'Organization name must be 2-80 characters.', HttpStatus.BAD_REQUEST);
    }
    const slug = `${slugify(name) || 'org'}-${Date.now().toString(36).slice(-5)}`;
    const org = await this.prisma.organization.create({
      data: { name, slug, ownerId: auth.userId, isPersonal: false, status: 'ACTIVE' },
    });
    await this.prisma.organizationMember.create({
      data: { organizationId: org.id, userId: auth.userId, role: 'ORGANIZATION_OWNER' },
    });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: org.id,
      action: 'organization.created',
      resourceType: 'Organization',
      resourceId: org.id,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      role: 'ORGANIZATION_OWNER',
      isPersonal: false,
      status: org.status,
      createdAt: org.createdAt,
    };
  }

  @Get('organizations/:id')
  async get(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    const member = await this.requireMembership(auth.userId, id);
    const o = member.organization;
    return {
      id: o.id,
      name: o.name,
      slug: o.slug,
      status: o.status,
      isPersonal: o.isPersonal,
      monthlyBudgetCents: o.monthlyBudgetCents,
      budgetAlertThresholdPercent: o.budgetAlertThresholdPercent,
      role: member.role,
      createdAt: o.createdAt,
    };
  }

  @Patch('organizations/:id')
  async update(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { name?: string; monthlyBudgetCents?: number | null; budgetAlertThresholdPercent?: number },
  ) {
    const member = await this.requireMembership(auth.userId, id);
    if (member.role !== 'ORGANIZATION_OWNER' && member.role !== 'ORGANIZATION_ADMIN') {
      throw new AppError('FORBIDDEN', 'Only organization owners or admins can update organization settings.', HttpStatus.FORBIDDEN);
    }
    const updated = await this.prisma.organization.update({
      where: { id },
      data: {
        ...(body.name ? { name: body.name.trim() } : {}),
        ...(body.monthlyBudgetCents !== undefined ? { monthlyBudgetCents: body.monthlyBudgetCents } : {}),
        ...(body.budgetAlertThresholdPercent !== undefined ? { budgetAlertThresholdPercent: body.budgetAlertThresholdPercent } : {}),
      },
    });
    return updated;
  }

  @Get('organizations/:id/members')
  async listMembers(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    await this.requireMembership(auth.userId, id);
    const members = await this.prisma.organizationMember.findMany({
      where: { organizationId: id },
      include: { user: true },
      orderBy: { createdAt: 'asc' },
    });
    return members.map((m) => ({
      userId: m.userId,
      name: m.user.name,
      email: m.user.email,
      role: m.role,
      mfaEnabled: m.user.mfaEnabled,
      joinedAt: m.createdAt,
    }));
  }

  @Patch('organizations/:id/members/:userId')
  async updateMemberRole(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Param('userId') targetUserId: string,
    @Body() body: { role: OrganizationRole },
    @Req() req: AuthedRequest,
  ) {
    const actor = await this.requireMembership(auth.userId, id);
    const allowed = assignableOrgRoles(actor.role as OrganizationRole);
    if (!allowed.includes(body?.role)) {
      throw new AppError('FORBIDDEN', 'You cannot assign this organization role.', HttpStatus.FORBIDDEN);
    }
    if (targetUserId === actor.organization.ownerId) {
      throw new AppError('FORBIDDEN', 'Cannot change the role of the organization owner.', HttpStatus.FORBIDDEN);
    }
    const updated = await this.prisma.organizationMember.update({
      where: { organizationId_userId: { organizationId: id, userId: targetUserId } },
      data: { role: body.role },
    });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: id,
      action: 'organization.member.role_updated',
      resourceType: 'OrganizationMember',
      resourceId: targetUserId,
      metadata: { role: body.role },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return updated;
  }

  @Delete('organizations/:id/members/:userId')
  async removeMember(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Param('userId') targetUserId: string,
    @Req() req: AuthedRequest,
  ) {
    const actor = await this.requireMembership(auth.userId, id);
    if (actor.role !== 'ORGANIZATION_OWNER' && actor.role !== 'ORGANIZATION_ADMIN') {
      throw new AppError('FORBIDDEN', 'Only owners or admins can remove members.', HttpStatus.FORBIDDEN);
    }
    if (targetUserId === actor.organization.ownerId) {
      throw new AppError('FORBIDDEN', 'The organization owner cannot be removed.', HttpStatus.FORBIDDEN);
    }
    await this.prisma.organizationMember.delete({
      where: { organizationId_userId: { organizationId: id, userId: targetUserId } },
    });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: id,
      action: 'organization.member.removed',
      resourceType: 'OrganizationMember',
      resourceId: targetUserId,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    return { removed: true };
  }

  @Get('organizations/:id/invitations')
  async listInvitations(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    await this.requireMembership(auth.userId, id);
    return this.prisma.invitation.findMany({
      where: { organizationId: id, acceptedAt: null, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  @Post('organizations/:id/invitations')
  async createInvitation(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { email: string; role: OrganizationRole },
    @Req() req: AuthedRequest,
  ) {
    const actor = await this.requireMembership(auth.userId, id);
    const allowed = assignableOrgRoles(actor.role as OrganizationRole);
    if (!allowed.includes(body?.role)) {
      throw new AppError('FORBIDDEN', 'You cannot invite a member with that role.', HttpStatus.FORBIDDEN);
    }
    const email = body.email?.toLowerCase().trim();
    if (!email || !email.includes('@')) {
      throw new AppError('VALIDATION_FAILED', 'Valid email address is required.', HttpStatus.BAD_REQUEST);
    }

    const existingUser = await this.prisma.user.findUnique({ where: { email }, select: { id: true, deletedAt: true } });
    if (existingUser && !existingUser.deletedAt) {
      const alreadyMember = await this.prisma.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId: id, userId: existingUser.id } },
      });
      if (alreadyMember) {
        throw new AppError('CONFLICT', `${email} is already a member of this workspace.`, HttpStatus.CONFLICT);
      }
    }

    // Revoke older pending invites for the same email in this org so only the latest link is active
    await this.prisma.invitation.updateMany({
      where: { organizationId: id, email, acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    const token = generateOpaqueToken(24);
    const invitation = await this.prisma.invitation.create({
      data: {
        organizationId: id,
        email,
        role: body.role,
        tokenHash: token.hash,
        invitedById: auth.userId,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });
    await this.audit.log({
      actorId: auth.userId,
      organizationId: id,
      action: 'organization.invitation.created',
      resourceType: 'Invitation',
      resourceId: invitation.id,
      metadata: { email, role: body.role },
      ipAddress: req.ip,
      requestId: req.requestId,
    });
    if (!this.appConfig.config.isTest) {
      await this.emailService
        .sendTeamInvitationEmail({
          to: email,
          inviterName: auth.name || auth.email,
          organizationName: actor.organization.name,
          role: body.role,
          inviteToken: token.token,
        })
        .catch(() => {});
    }
    const devAcceptUrl =
      this.appConfig.config.isDevelopment || this.appConfig.config.isTest
        ? `${this.appConfig.config.webPublicUrl}/auth/accept-invite?token=${token.token}`
        : undefined;
    return { invitation, ...(devAcceptUrl ? { devAcceptUrl, devInviteToken: token.token } : {}) };
  }

  @Delete('organizations/:id/invitations/:invitationId')
  async revokeInvitation(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Param('invitationId') invitationId: string) {
    const actor = await this.requireMembership(auth.userId, id);
    if (actor.role !== 'ORGANIZATION_OWNER' && actor.role !== 'ORGANIZATION_ADMIN') {
      throw new AppError('FORBIDDEN', 'Only owners or admins can revoke invitations.', HttpStatus.FORBIDDEN);
    }
    await this.prisma.invitation.updateMany({
      where: { id: invitationId, organizationId: id },
      data: { revokedAt: new Date() },
    });
    return { revoked: true };
  }

  @Public()
  @Get('invitations/preview')
  async previewInvitation(@Query('token') token?: string) {
    const rawToken = String(token ?? '').trim();
    if (!rawToken) {
      throw new AppError('VALIDATION_FAILED', 'Invitation token is required.', HttpStatus.BAD_REQUEST);
    }
    const inv = await this.prisma.invitation.findUnique({
      where: { tokenHash: hashOpaqueToken(rawToken) },
      include: {
        organization: { select: { id: true, name: true, deletedAt: true } },
        invitedBy: { select: { name: true, email: true } },
      },
    });
    if (!inv || inv.organization.deletedAt) {
      throw new AppError('NOT_FOUND', 'This invitation link is invalid.', HttpStatus.NOT_FOUND);
    }
    if (inv.revokedAt) {
      throw new AppError('VALIDATION_FAILED', 'This invitation was revoked by the workspace administrator.', HttpStatus.BAD_REQUEST);
    }
    if (inv.acceptedAt) {
      throw new AppError('CONFLICT', 'This invitation has already been accepted. Please sign in to access your workspace.', HttpStatus.CONFLICT);
    }
    if (inv.expiresAt < new Date()) {
      throw new AppError('VALIDATION_FAILED', 'This invitation link has expired. Ask your workspace administrator to send a new invite.', HttpStatus.BAD_REQUEST);
    }

    const existingUser = await this.prisma.user.findUnique({
      where: { email: inv.email.toLowerCase() },
      select: { id: true, deletedAt: true },
    });

    return {
      email: inv.email.toLowerCase(),
      role: inv.role,
      organizationId: inv.organizationId,
      organizationName: inv.organization.name,
      inviterName: inv.invitedBy?.name || inv.invitedBy?.email || 'Workspace Administrator',
      expiresAt: inv.expiresAt.toISOString(),
      accountExists: Boolean(existingUser && !existingUser.deletedAt),
    };
  }

  @Public()
  @Post('invitations/accept-with-password')
  @HttpCode(HttpStatus.OK)
  async acceptInvitationWithPassword(
    @Body() body: { token?: string; name?: string; password?: string },
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const rawToken = String(body?.token ?? '').trim();
    if (!rawToken) {
      throw new AppError('VALIDATION_FAILED', 'Invitation token is required.', HttpStatus.BAD_REQUEST);
    }
    const parsedPassword = passwordSchema.safeParse(body?.password ?? '');
    if (!parsedPassword.success) {
      throw new AppError(
        'VALIDATION_FAILED',
        parsedPassword.error.issues[0]?.message || 'Password must be at least 12 characters with uppercase, lowercase, and a number.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const inv = await this.prisma.invitation.findUnique({
      where: { tokenHash: hashOpaqueToken(rawToken) },
      include: { organization: { select: { id: true, name: true, deletedAt: true } } },
    });
    if (!inv || inv.organization.deletedAt || inv.acceptedAt || inv.revokedAt || inv.expiresAt < new Date()) {
      throw new AppError('VALIDATION_FAILED', 'Invitation is invalid, revoked, already used, or expired.', HttpStatus.BAD_REQUEST);
    }

    const email = inv.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing && !existing.deletedAt) {
      throw new AppError(
        'ACCOUNT_EXISTS',
        'An account already exists for this email address. Please sign in with your existing password to accept this invitation.',
        HttpStatus.CONFLICT,
      );
    }

    const cleanName = sanitizePlainText(body?.name ?? '', 100) || email.split('@')[0] || 'Team Member';
    const passwordHash = await hashPassword(parsedPassword.data, this.appConfig.config.isTest ? 4 : 12);

    const user = await this.prisma.user.create({
      data: {
        email,
        name: cleanName,
        passwordHash,
        role: 'CUSTOMER',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
        lastLoginAt: new Date(),
      },
    });

    await this.prisma.organizationMember.upsert({
      where: { organizationId_userId: { organizationId: inv.organizationId, userId: user.id } },
      update: { role: inv.role },
      create: { organizationId: inv.organizationId, userId: user.id, role: inv.role },
    });

    await this.prisma.invitation.update({
      where: { id: inv.id },
      data: { acceptedAt: new Date() },
    });

    const refresh = generateOpaqueToken(32);
    const expiresAt = new Date(Date.now() + this.appConfig.config.refreshTokenTtlSeconds * 1000);
    const clientIp = extractClientIp(req.ip, req.headers) ?? null;
    const session = await this.prisma.session.create({
      data: {
        userId: user.id,
        refreshTokenHash: refresh.hash,
        ipAddress: clientIp,
        userAgent: req.header('user-agent') ?? null,
        expiresAt,
      },
    });

    const isProd = this.appConfig.config.isProduction;
    res.cookie('cb_refresh', refresh.token, {
      httpOnly: true,
      sameSite: isProd ? 'none' : 'lax',
      secure: isProd,
      path: '/v1/auth',
      maxAge: this.appConfig.config.refreshTokenTtlSeconds * 1000,
    });

    const accessToken = signAccessToken(
      { sub: user.id, sid: session.id, role: user.role },
      this.appConfig.config.authSecret,
      this.appConfig.config.accessTokenTtlSeconds,
    );

    await this.audit.log({
      actorId: user.id,
      organizationId: inv.organizationId,
      action: 'organization.invitation.accepted_with_password',
      resourceType: 'Invitation',
      resourceId: inv.id,
      metadata: { email, role: inv.role, organizationName: inv.organization.name },
      ipAddress: clientIp ?? undefined,
      requestId: req.requestId,
    });

    return {
      accessToken,
      expiresIn: this.appConfig.config.accessTokenTtlSeconds,
      organizationId: inv.organizationId,
      organizationName: inv.organization.name,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        mfaEnabled: user.mfaEnabled,
        emailVerified: true,
        createdAt: user.createdAt.toISOString(),
      },
    };
  }

  @Post('invitations/accept')
  async acceptInvitation(@CurrentAuth() auth: AuthContext, @Body() body: { token: string }) {
    if (!body?.token) {
      throw new AppError('VALIDATION_FAILED', 'Invitation token is required.', HttpStatus.BAD_REQUEST);
    }
    const inv = await this.prisma.invitation.findUnique({ where: { tokenHash: hashOpaqueToken(body.token) } });
    if (!inv || inv.acceptedAt || inv.revokedAt || inv.expiresAt < new Date()) {
      throw new AppError('VALIDATION_FAILED', 'Invitation is invalid, revoked, or expired.', HttpStatus.BAD_REQUEST);
    }
    if (inv.email.toLowerCase() !== auth.email.toLowerCase()) {
      throw new AppError('FORBIDDEN', 'This invitation was issued for a different email address.', HttpStatus.FORBIDDEN);
    }
    await this.prisma.organizationMember.upsert({
      where: { organizationId_userId: { organizationId: inv.organizationId, userId: auth.userId } },
      update: { role: inv.role },
      create: { organizationId: inv.organizationId, userId: auth.userId, role: inv.role },
    });
    await this.prisma.invitation.update({ where: { id: inv.id }, data: { acceptedAt: new Date() } });
    return { organizationId: inv.organizationId };
  }
}
