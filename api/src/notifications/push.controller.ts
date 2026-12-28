import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@cloudbase/shared';
import { CurrentAuth, RequirePermissions, RequireRoles, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { PushService } from './push.service';

@ApiTags('Admin Push Notifications')
@ApiBearerAuth()
@RequireRoles(UserRole.SUPPORT_AGENT, UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/push')
export class PushController {
  constructor(private readonly pushService: PushService) {}

  @Get('status')
  @RequirePermissions('admin:read')
  async status(@CurrentAuth() auth: AuthContext) {
    return this.pushService.getStatusForUser(auth.userId);
  }

  @Post('subscribe')
  @RequirePermissions('admin:read')
  @HttpCode(HttpStatus.OK)
  async subscribe(
    @CurrentAuth() auth: AuthContext,
    @Body()
    body: {
      endpoint?: string;
      keys?: { p256dh?: string; auth?: string };
      deviceLabel?: string;
    },
    @Req() req: AuthedRequest,
  ) {
    const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;
    return this.pushService.subscribe(auth.userId, body, ua);
  }

  @Post('unsubscribe')
  @RequirePermissions('admin:read')
  @HttpCode(HttpStatus.OK)
  async unsubscribe(
    @CurrentAuth() auth: AuthContext,
    @Body() body: { endpoint?: string; id?: string },
  ) {
    return this.pushService.unsubscribe(auth.userId, body ?? {});
  }

  @Post('test')
  @RequirePermissions('admin:read')
  @HttpCode(HttpStatus.OK)
  async sendTest(@CurrentAuth() auth: AuthContext) {
    return this.pushService.sendTestPush(auth.userId);
  }
}
