import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@cloudbase/shared';
import {
  CurrentAuth,
  RequirePermissions,
  RequireRoles,
  type AuthContext,
  type AuthedRequest,
} from '../common/auth.guard';
import { VpsService, type CreateVpsPlanPayload } from './vps.service';

@ApiTags('Admin VPS')
@ApiBearerAuth()
@RequireRoles(UserRole.SUPPORT_AGENT, UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin')
export class VpsAdminController {
  constructor(private readonly vpsService: VpsService) {}

  @Get('vps/overview')
  @RequirePermissions('admin:read')
  async overview() {
    return this.vpsService.getAdminOverview();
  }

  @Post('vps/test-connection')
  @RequirePermissions('admin:providers')
  @HttpCode(HttpStatus.OK)
  async testConnection() {
    return this.vpsService.testContaboConnection();
  }

  @Get('vps')
  @RequirePermissions('admin:read')
  async listInstances(@Query('status') status?: string) {
    return this.vpsService.listAdminInstances(status);
  }

  @Post('vps/:id/actions')
  @RequirePermissions('admin:write')
  @HttpCode(HttpStatus.OK)
  async adminAction(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { action: 'start' | 'stop' | 'reboot' | 'suspend' | 'resume' | 'terminate' | 'retry-provision' },
    @Req() req: AuthedRequest,
  ) {
    return this.vpsService.performAdminAction({
      actorId: auth.userId,
      id,
      action: body?.action,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
  }

  @Get('vps-plans')
  @RequirePermissions('admin:read')
  async listPlans() {
    return this.vpsService.listAdminPlans();
  }

  @Post('vps-plans')
  @RequirePermissions('admin:pricing')
  async createPlan(@CurrentAuth() auth: AuthContext, @Body() body: CreateVpsPlanPayload, @Req() req: AuthedRequest) {
    return this.vpsService.createAdminPlan(auth.userId, body, { ip: req.ip, requestId: req.requestId });
  }

  @Patch('vps-plans/:code')
  @RequirePermissions('admin:pricing')
  async updatePlan(
    @CurrentAuth() auth: AuthContext,
    @Param('code') code: string,
    @Body() body: Partial<CreateVpsPlanPayload>,
    @Req() req: AuthedRequest,
  ) {
    return this.vpsService.updateAdminPlan(auth.userId, code, body, { ip: req.ip, requestId: req.requestId });
  }

  @Delete('vps-plans/:code')
  @RequirePermissions('admin:pricing')
  async deletePlan(@CurrentAuth() auth: AuthContext, @Param('code') code: string, @Req() req: AuthedRequest) {
    return this.vpsService.deleteAdminPlan(auth.userId, code, { ip: req.ip, requestId: req.requestId });
  }
}
