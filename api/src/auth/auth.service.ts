import { HttpStatus, Injectable } from '@nestjs/common';
import {
  consumeRecoveryCode,
  generateMfaSetup,
  generateOpaqueToken,
  generateRecoveryCodes,
  hashOpaqueToken,
  hashPassword,
  signAccessToken,
  signMfaChallenge,
  verifyMfaChallenge,
  verifyMfaToken,
  verifyPassword,
} from '@cloudbase/auth';
import { loginSchema, passwordSchema, registerSchema, slugify } from '@cloudbase/shared';
import { PrismaService } from '../common/prisma.service';
import { AppConfigService } from '../common/config.service';
import { AppError } from '../common/errors';
import { AuditService } from '../audit/audit.service';
import { EmailService } from '../notifications/email.service';

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
  requestId?: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
    private readonly audit: AuditService,
    private readonly emailService: EmailService,
  ) {}

  private serializeUser(u: {
    id: string;
    email: string;
    name: string;
    role: string;
    mfaEnabled: boolean;
    emailVerifiedAt: Date | null;
    createdAt: Date;
  }) {
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      mfaEnabled: u.mfaEnabled,
      emailVerified: Boolean(u.emailVerifiedAt),
      createdAt: u.createdAt,
    };
  }

  async register(rawInput: unknown, meta: RequestMeta) {
    const input = registerSchema.parse(rawInput);
    const email = input.email.toLowerCase().trim();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new AppError('CONFLICT', 'An account with this email address already exists.', HttpStatus.CONFLICT);
    }
    const passwordHash = await hashPassword(input.password, this.appConfig.config.isTest ? 4 : 12);
    const verification = generateOpaqueToken(32);

    const user = await this.prisma.user.create({
      data: {
        email,
        name: input.name.trim(),
        passwordHash,
        role: 'CUSTOMER',
        status: this.appConfig.config.isTest ? 'ACTIVE' : 'PENDING_VERIFICATION',
        emailVerifiedAt: this.appConfig.config.isTest ? new Date() : null,
      },
    });

    const orgName = input.organizationName?.trim() || `${input.name.trim()}'s Workspace`;
    const baseSlug = slugify(orgName) || 'workspace';
    const slug = `${baseSlug}-${user.id.slice(-6)}`;

    const org = await this.prisma.organization.create({
      data: {
        name: orgName,
        slug,
        ownerId: user.id,
        isPersonal: !input.organizationName,
        status: 'ACTIVE',
      },
    });

    await this.prisma.organizationMember.create({
      data: {
        organizationId: org.id,
        userId: user.id,
        role: 'ORGANIZATION_OWNER',
      },
    });

    await this.prisma.verificationToken.create({
      data: {
        userId: user.id,
        type: 'EMAIL_VERIFICATION',
        tokenHash: verification.hash,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    await this.audit.log({
      actorId: user.id,
      organizationId: org.id,
      action: 'auth.register',
      resourceType: 'User',
      resourceId: user.id,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    if (!this.appConfig.config.isTest) {
      void this.emailService
        .sendWelcomeVerifyEmail({
          to: user.email,
          name: user.name,
          organizationName: org.name,
          verificationToken: verification.token,
        })
        .catch(() => {});
    }

    const devVerificationUrl =
      this.appConfig.config.isDevelopment || this.appConfig.config.isTest
        ? `${this.appConfig.config.webPublicUrl}/auth/verify-email?token=${verification.token}`
        : undefined;

    return {
      user: this.serializeUser(user),
      organization: { id: org.id, name: org.name, slug: org.slug },
      emailVerificationRequired: !user.emailVerifiedAt,
      ...(devVerificationUrl ? { devVerificationUrl, devVerificationToken: verification.token } : {}),
    };
  }

  async verifyEmail(token: string) {
    if (!token) throw new AppError('VALIDATION_FAILED', 'Verification token is required.', HttpStatus.BAD_REQUEST);
    const hash = hashOpaqueToken(token);
    const row = await this.prisma.verificationToken.findUnique({ where: { tokenHash: hash } });
    if (!row || row.type !== 'EMAIL_VERIFICATION' || row.usedAt || row.expiresAt < new Date()) {
      throw new AppError('VALIDATION_FAILED', 'Verification token is invalid or expired.', HttpStatus.BAD_REQUEST);
    }
    await this.prisma.verificationToken.update({ where: { id: row.id }, data: { usedAt: new Date() } });
    const verifiedUser = await this.prisma.user.update({
      where: { id: row.userId },
      data: { emailVerifiedAt: new Date(), status: 'ACTIVE' },
    });
    if (!this.appConfig.config.isTest) {
      void this.emailService.sendEmailVerifiedEmail({ to: verifiedUser.email, name: verifiedUser.name }).catch(() => {});
    }
    return { verified: true };
  }

  async resendVerification(rawEmail: string, meta?: RequestMeta) {
    const email = String(rawEmail ?? '').toLowerCase().trim();
    if (!email) {
      throw new AppError('VALIDATION_FAILED', 'Please enter your email address.', HttpStatus.BAD_REQUEST);
    }
    const user = await this.prisma.user.findUnique({ where: { email } });
    // Avoid account enumeration: return generic success for unknown, suspended, or already-verified emails
    if (!user || user.deletedAt || user.status === 'SUSPENDED' || user.emailVerifiedAt) {
      return { sent: true };
    }

    // 60-second cooldown to prevent verification email abuse
    const recent = await this.prisma.verificationToken.findFirst({
      where: {
        userId: user.id,
        type: 'EMAIL_VERIFICATION',
        createdAt: { gte: new Date(Date.now() - 60 * 1000) },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (recent) {
      throw new AppError(
        'RATE_LIMITED',
        'A verification email was just sent. Please wait 60 seconds and check your inbox or spam folder.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await this.prisma.verificationToken.updateMany({
      where: { userId: user.id, type: 'EMAIL_VERIFICATION', usedAt: null },
      data: { usedAt: new Date() },
    });

    const verification = generateOpaqueToken(32);
    await this.prisma.verificationToken.create({
      data: {
        userId: user.id,
        type: 'EMAIL_VERIFICATION',
        tokenHash: verification.hash,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    const org = await this.prisma.organization.findFirst({
      where: { ownerId: user.id, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true },
    });

    if (!this.appConfig.config.isTest) {
      void this.emailService
        .sendWelcomeVerifyEmail({
          to: user.email,
          name: user.name,
          organizationName: org?.name || `${user.name}'s Workspace`,
          verificationToken: verification.token,
        })
        .catch(() => {});
    }

    await this.audit.log({
      actorId: user.id,
      organizationId: org?.id,
      action: 'auth.resend_verification',
      resourceType: 'User',
      resourceId: user.id,
      ipAddress: meta?.ip,
      userAgent: meta?.userAgent,
      requestId: meta?.requestId,
    });

    return { sent: true };
  }

  async login(rawInput: unknown, meta: RequestMeta) {
    const input = loginSchema.parse(rawInput);
    const email = input.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });

    if (!user || user.deletedAt || !user.passwordHash) {
      throw new AppError('UNAUTHENTICATED', 'Invalid email or password.', HttpStatus.UNAUTHORIZED);
    }
    if (user.status === 'SUSPENDED') {
      throw new AppError('ACCOUNT_SUSPENDED', user.suspendedReason || 'This account is suspended.', HttpStatus.FORBIDDEN);
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new AppError('RATE_LIMITED', 'Account temporarily locked after repeated failed attempts.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const validPassword = await verifyPassword(input.password, user.passwordHash);
    if (!validPassword) {
      const nextCount = user.failedLoginCount + 1;
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginCount: nextCount,
          lockedUntil: nextCount >= 10 ? new Date(Date.now() + 15 * 60 * 1000) : null,
        },
      });
      throw new AppError('UNAUTHENTICATED', 'Invalid email or password.', HttpStatus.UNAUTHORIZED);
    }

    if (!user.emailVerifiedAt || user.status === 'PENDING_VERIFICATION') {
      throw new AppError(
        'EMAIL_NOT_VERIFIED',
        'Please verify your email address before signing in. Check your inbox for the verification link or request a new one.',
        HttpStatus.FORBIDDEN,
      );
    }

    if (user.mfaEnabled && user.mfaSecretEncrypted) {
      if (!input.mfaToken) {
        const challenge = signMfaChallenge(user.id, this.appConfig.config.authSecret);
        return { mfaRequired: true, mfaChallenge: challenge };
      }
      if (input.mfaChallenge) {
        try {
          const c = verifyMfaChallenge(input.mfaChallenge, this.appConfig.config.authSecret);
          if (c.sub !== user.id) throw new Error('mismatch');
        } catch {
          throw new AppError('UNAUTHENTICATED', 'Invalid or expired MFA challenge.', HttpStatus.UNAUTHORIZED);
        }
      }
      const secret = this.appConfig.cipher.decryptSecret(user.mfaSecretEncrypted);
      const totpValid = verifyMfaToken(input.mfaToken, secret);
      if (!totpValid) {
        const remaining = consumeRecoveryCode(input.mfaToken, user.mfaRecoveryHashes);
        if (!remaining) {
          throw new AppError('UNAUTHENTICATED', 'Invalid MFA verification code.', HttpStatus.UNAUTHORIZED);
        }
        await this.prisma.user.update({ where: { id: user.id }, data: { mfaRecoveryHashes: remaining } });
      }
    }

    const refresh = generateOpaqueToken(32);
    const expiresAt = new Date(Date.now() + this.appConfig.config.refreshTokenTtlSeconds * 1000);
    const session = await this.prisma.session.create({
      data: {
        userId: user.id,
        refreshTokenHash: refresh.hash,
        ipAddress: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
        expiresAt,
      },
    });

    await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });

    const accessToken = signAccessToken(
      { sub: user.id, sid: session.id, role: user.role },
      this.appConfig.config.authSecret,
      this.appConfig.config.accessTokenTtlSeconds,
    );

    await this.audit.log({
      actorId: user.id,
      action: 'auth.login',
      resourceType: 'Session',
      resourceId: session.id,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return {
      accessToken,
      refreshToken: refresh.token,
      expiresIn: this.appConfig.config.accessTokenTtlSeconds,
      user: this.serializeUser(user),
    };
  }

  async refresh(refreshToken: string | undefined, meta: RequestMeta) {
    if (!refreshToken) {
      throw new AppError('UNAUTHENTICATED', 'Missing refresh token.', HttpStatus.UNAUTHORIZED);
    }
    const hash = hashOpaqueToken(refreshToken);
    const existing = await this.prisma.session.findUnique({
      where: { refreshTokenHash: hash },
      include: { user: true },
    });
    if (!existing || existing.revokedAt || existing.expiresAt < new Date() || existing.user.deletedAt) {
      throw new AppError('UNAUTHENTICATED', 'Refresh token is invalid or expired.', HttpStatus.UNAUTHORIZED);
    }
    if (existing.user.status === 'SUSPENDED') {
      throw new AppError('ACCOUNT_SUSPENDED', 'Account is suspended.', HttpStatus.FORBIDDEN);
    }
    if (!existing.user.emailVerifiedAt || existing.user.status === 'PENDING_VERIFICATION') {
      throw new AppError('EMAIL_NOT_VERIFIED', 'Please verify your email address before continuing.', HttpStatus.FORBIDDEN);
    }

    // Rotate refresh token on every use
    const nextRefresh = generateOpaqueToken(32);
    const nextExpires = new Date(Date.now() + this.appConfig.config.refreshTokenTtlSeconds * 1000);
    await this.prisma.session.update({
      where: { id: existing.id },
      data: {
        refreshTokenHash: nextRefresh.hash,
        expiresAt: nextExpires,
        lastUsedAt: new Date(),
        ipAddress: meta.ip ?? existing.ipAddress,
        userAgent: meta.userAgent ?? existing.userAgent,
      },
    });

    const accessToken = signAccessToken(
      { sub: existing.user.id, sid: existing.id, role: existing.user.role },
      this.appConfig.config.authSecret,
      this.appConfig.config.accessTokenTtlSeconds,
    );

    return {
      accessToken,
      refreshToken: nextRefresh.token,
      expiresIn: this.appConfig.config.accessTokenTtlSeconds,
      user: this.serializeUser(existing.user),
    };
  }

  async logout(sessionId?: string) {
    if (sessionId) {
      await this.prisma.session.updateMany({ where: { id: sessionId }, data: { revokedAt: new Date() } });
    }
    return { loggedOut: true };
  }

  async forgotPassword(email: string) {
    const normalized = email?.toLowerCase().trim();
    if (!normalized) return { sent: true };
    const user = await this.prisma.user.findUnique({ where: { email: normalized } });
    if (!user || user.deletedAt) return { sent: true };

    // Invalidate any previous unused reset tokens for this account
    await this.prisma.verificationToken.updateMany({
      where: { userId: user.id, type: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: new Date() },
    });

    const reset = generateOpaqueToken(32);
    await this.prisma.verificationToken.create({
      data: {
        userId: user.id,
        type: 'PASSWORD_RESET',
        tokenHash: reset.hash,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    if (!this.appConfig.config.isTest) {
      await this.emailService
        .sendPasswordResetEmail({ to: user.email, name: user.name, resetToken: reset.token })
        .catch(() => {});
    }
    return {
      sent: true,
      ...(this.appConfig.config.isDevelopment || this.appConfig.config.isTest ? { devResetToken: reset.token } : {}),
    };
  }

  async resetPassword(token: string, newPassword: string) {
    passwordSchema.parse(newPassword);
    const hash = hashOpaqueToken(token);
    const row = await this.prisma.verificationToken.findUnique({ where: { tokenHash: hash } });
    if (!row || row.type !== 'PASSWORD_RESET' || row.usedAt || row.expiresAt < new Date()) {
      throw new AppError('VALIDATION_FAILED', 'Password reset token is invalid or expired.', HttpStatus.BAD_REQUEST);
    }
    const passwordHash = await hashPassword(newPassword, this.appConfig.config.isTest ? 4 : 12);
    await this.prisma.verificationToken.update({ where: { id: row.id }, data: { usedAt: new Date() } });
    const existingUser = await this.prisma.user.findUnique({ where: { id: row.userId }, select: { emailVerifiedAt: true, status: true } });
    const updatedUser = await this.prisma.user.update({
      where: { id: row.userId },
      data: {
        passwordHash,
        failedLoginCount: 0,
        lockedUntil: null,
        // Completing an emailed password reset also proves email ownership
        ...(existingUser && !existingUser.emailVerifiedAt
          ? { emailVerifiedAt: new Date(), status: existingUser.status === 'PENDING_VERIFICATION' ? 'ACTIVE' : existingUser.status }
          : {}),
      },
    });
    // Revoke all active sessions on password reset
    await this.prisma.session.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!this.appConfig.config.isTest) {
      void this.emailService.sendPasswordChangedEmail({ to: updatedUser.email, name: updatedUser.name }).catch(() => {});
    }
    return { reset: true };
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) {
      throw new AppError('NOT_FOUND', 'User not found.', HttpStatus.NOT_FOUND);
    }
    const memberships = await this.prisma.organizationMember.findMany({
      where: { userId, organization: { deletedAt: null } },
      include: { organization: true },
      orderBy: { createdAt: 'asc' },
    });
    return {
      user: this.serializeUser(user),
      organizations: memberships.map((m) => ({
        id: m.organization.id,
        name: m.organization.name,
        slug: m.organization.slug,
        role: m.role,
        isPersonal: m.organization.isPersonal,
        status: m.organization.status,
      })),
    };
  }

  async setupMfa(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new AppError('NOT_FOUND', 'User not found.', HttpStatus.NOT_FOUND);
    const setup = await generateMfaSetup(user.email, 'Database Orbit');
    const encrypted = this.appConfig.cipher.encryptSecret(setup.secret);
    await this.prisma.user.update({
      where: { id: userId },
      data: { mfaSecretEncrypted: encrypted },
    });
    return setup;
  }

  async enableMfa(userId: string, token: string, meta: RequestMeta) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.mfaSecretEncrypted) {
      throw new AppError('VALIDATION_FAILED', 'MFA setup has not been initiated.', HttpStatus.BAD_REQUEST);
    }
    const secret = this.appConfig.cipher.decryptSecret(user.mfaSecretEncrypted);
    if (!verifyMfaToken(token, secret)) {
      throw new AppError('VALIDATION_FAILED', 'Invalid TOTP verification code.', HttpStatus.BAD_REQUEST);
    }
    const { codes, hashes } = generateRecoveryCodes(8);
    await this.prisma.user.update({
      where: { id: userId },
      data: { mfaEnabled: true, mfaRecoveryHashes: hashes },
    });
    await this.audit.log({
      actorId: userId,
      action: 'auth.mfa.enabled',
      resourceType: 'User',
      resourceId: userId,
      ipAddress: meta.ip,
      requestId: meta.requestId,
    });
    return { recoveryCodes: codes };
  }

  async disableMfa(userId: string, password: string, token: string, meta: RequestMeta) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.passwordHash || !user.mfaEnabled || !user.mfaSecretEncrypted) {
      throw new AppError('VALIDATION_FAILED', 'MFA is not enabled on this account.', HttpStatus.BAD_REQUEST);
    }
    if (!(await verifyPassword(password, user.passwordHash))) {
      throw new AppError('UNAUTHENTICATED', 'Invalid password.', HttpStatus.UNAUTHORIZED);
    }
    const secret = this.appConfig.cipher.decryptSecret(user.mfaSecretEncrypted);
    if (!verifyMfaToken(token, secret)) {
      throw new AppError('UNAUTHENTICATED', 'Invalid MFA verification code.', HttpStatus.UNAUTHORIZED);
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { mfaEnabled: false, mfaSecretEncrypted: null, mfaRecoveryHashes: [] },
    });
    await this.audit.log({
      actorId: userId,
      action: 'auth.mfa.disabled',
      resourceType: 'User',
      resourceId: userId,
      ipAddress: meta.ip,
      requestId: meta.requestId,
    });
    return { disabled: true };
  }

  async listSessions(userId: string, currentSessionId?: string) {
    const sessions = await this.prisma.session.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastUsedAt: 'desc' },
    });
    return sessions.map((s) => ({
      id: s.id,
      userAgent: s.userAgent,
      ipAddress: s.ipAddress,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      current: s.id === currentSessionId,
    }));
  }

  async revokeSession(userId: string, sessionId: string) {
    await this.prisma.session.updateMany({
      where: { id: sessionId, userId },
      data: { revokedAt: new Date() },
    });
    return { revoked: true };
  }
}
