import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentAuth, Public, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { extractClientIp } from '../common/client-ip';
import { AppConfigService } from '../common/config.service';
import { AuthService } from './auth.service';

const REFRESH_COOKIE = 'cb_refresh';

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly appConfig: AppConfigService,
  ) {}

  private setRefreshCookie(res: Response, refreshToken: string) {
    const isProd = this.appConfig.config.isProduction;
    res.cookie(REFRESH_COOKIE, refreshToken, {
      httpOnly: true,
      sameSite: isProd ? 'none' : 'lax',
      secure: isProd,
      path: '/v1/auth',
      maxAge: this.appConfig.config.refreshTokenTtlSeconds * 1000,
    });
  }

  @Public()
  @Post('register')
  async register(@Body() body: unknown, @Req() req: AuthedRequest) {
    return this.authService.register(body, {
      ip: extractClientIp(req.ip, req.headers) ?? undefined,
      userAgent: req.header('user-agent'),
      requestId: req.requestId,
    });
  }

  @Public()
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  async verifyEmail(@Body() body: { token: string }) {
    return this.authService.verifyEmail(body?.token);
  }

  @Public()
  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  async resendVerification(@Body() body: { email?: string }, @Req() req: AuthedRequest) {
    return this.authService.resendVerification(body?.email ?? '', {
      ip: extractClientIp(req.ip, req.headers) ?? undefined,
      userAgent: req.header('user-agent'),
      requestId: req.requestId,
    });
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() body: unknown, @Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.login(body, {
      ip: extractClientIp(req.ip, req.headers) ?? undefined,
      userAgent: req.header('user-agent'),
      requestId: req.requestId,
    });
    if ('refreshToken' in result && result.refreshToken) {
      this.setRefreshCookie(res, result.refreshToken);
      const { refreshToken, ...pub } = result;
      return { ...pub, ...(this.appConfig.config.isTest ? { refreshToken } : {}) };
    }
    return result;
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Body() body: { refreshToken?: string }, @Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const token = req.cookies?.[REFRESH_COOKIE] ?? body?.refreshToken;
    const result = await this.authService.refresh(token, {
      ip: extractClientIp(req.ip, req.headers) ?? undefined,
      userAgent: req.header('user-agent'),
      requestId: req.requestId,
    });
    this.setRefreshCookie(res, result.refreshToken);
    const { refreshToken, ...pub } = result;
    return { ...pub, ...(this.appConfig.config.isTest ? { refreshToken } : {}) };
  }

  @ApiBearerAuth()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@CurrentAuth() auth: AuthContext, @Res({ passthrough: true }) res: Response) {
    const isProd = this.appConfig.config.isProduction;
    res.clearCookie(REFRESH_COOKIE, {
      path: '/v1/auth',
      sameSite: isProd ? 'none' : 'lax',
      secure: isProd,
    });
    return this.authService.logout(auth.sessionId);
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() body: { email: string }) {
    return this.authService.forgotPassword(body?.email);
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() body: { token: string; password: string }) {
    return this.authService.resetPassword(body?.token, body?.password);
  }

  @ApiBearerAuth()
  @Get('me')
  async me(@CurrentAuth() auth: AuthContext) {
    return this.authService.me(auth.userId);
  }

  @ApiBearerAuth()
  @Post('mfa/setup')
  async setupMfa(@CurrentAuth() auth: AuthContext) {
    return this.authService.setupMfa(auth.userId);
  }

  @ApiBearerAuth()
  @Post('mfa/enable')
  async enableMfa(@CurrentAuth() auth: AuthContext, @Body() body: { token: string }, @Req() req: AuthedRequest) {
    return this.authService.enableMfa(auth.userId, body?.token, {
      ip: extractClientIp(req.ip, req.headers) ?? undefined,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Post('mfa/disable')
  async disableMfa(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { password: string; token: string },
    @Req() req: AuthedRequest,
  ) {
    return this.authService.disableMfa(auth.userId, body?.password, body?.token, {
      ip: extractClientIp(req.ip, req.headers) ?? undefined,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Get('sessions')
  async sessions(@CurrentAuth() auth: AuthContext) {
    return this.authService.listSessions(auth.userId, auth.sessionId);
  }

  @ApiBearerAuth()
  @Delete('sessions/:id')
  async revokeSession(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.authService.revokeSession(auth.userId, id);
  }
}
