import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentAuth, Public, RequireOrg, RequirePermissions, type AuthContext, type AuthedRequest } from '../common/auth.guard';
import { VpsService } from './vps.service';

@ApiTags('Cloud VPS')
@Controller('vps')
export class VpsController {
  constructor(private readonly vpsService: VpsService) {}

  @Public()
  @Get('catalog')
  async catalog() {
    return this.vpsService.getPublicCatalog();
  }

  @ApiBearerAuth()
  @Get()
  @RequireOrg()
  @RequirePermissions('databases:read')
  async list(@CurrentAuth() auth: AuthContext) {
    return this.vpsService.listOrgInstances(auth.organizationId!);
  }

  @ApiBearerAuth()
  @Post()
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createOrder(
    @CurrentAuth() auth: AuthContext,
    @Body()
    body: {
      planCode: string;
      osCode: string;
      region: string;
      interval?: 'MONTHLY' | 'ANNUAL';
      includeBackup?: boolean;
      label?: string;
      username?: string;
      rootPassword?: string;
    },
    @Req() req: AuthedRequest,
  ) {
    return this.vpsService.createDraftOrder({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      planCode: body?.planCode,
      osCode: body?.osCode,
      region: body?.region,
      interval: body?.interval,
      includeBackup: Boolean(body?.includeBackup),
      label: body?.label,
      username: body?.username,
      rootPassword: body?.rootPassword,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Post('paypal/orders/:orderId/capture')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async capturePayPalOrder(@CurrentAuth() auth: AuthContext, @Param('orderId') orderId: string) {
    return this.vpsService.capturePayPalOrderForVps(auth.organizationId!, orderId, auth.userId);
  }

  @ApiBearerAuth()
  @Post('backup-addon/paypal/orders/:orderId/capture')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async captureBackupAddonPayPalOrder(@CurrentAuth() auth: AuthContext, @Param('orderId') orderId: string) {
    return this.vpsService.capturePayPalOrderForBackupAddon(auth.organizationId!, orderId, auth.userId);
  }

  @ApiBearerAuth()
  @Get(':id')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async getOne(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.vpsService.getOrgInstance(auth.organizationId!, id);
  }

  @ApiBearerAuth()
  @Get(':id/credentials')
  @RequireOrg()
  @RequirePermissions('databases:read')
  async credentials(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Req() req: AuthedRequest) {
    return this.vpsService.revealCredentials(auth.organizationId!, auth.userId, id, {
      ip: req.ip,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Post(':id/actions')
  @RequireOrg()
  @RequirePermissions('databases:write')
  @HttpCode(HttpStatus.OK)
  async actions(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { action: 'start' | 'stop' | 'reboot' | 'reinstall'; username?: string; rootPassword?: string },
    @Req() req: AuthedRequest,
  ) {
    return this.vpsService.performClientAction({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      id,
      action: body?.action,
      username: body?.username,
      rootPassword: body?.rootPassword,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Patch(':id')
  @RequireOrg()
  @RequirePermissions('databases:write')
  async update(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { label?: string; autoRenew?: boolean; includeBackup?: boolean },
  ) {
    return this.vpsService.updateOrgInstance({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      id,
      label: body?.label,
      autoRenew: body?.autoRenew,
      includeBackup: body?.includeBackup,
    });
  }

  @ApiBearerAuth()
  @Post(':id/cancel')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { atPeriodEnd?: boolean },
    @Req() req: AuthedRequest,
  ) {
    return this.vpsService.cancelOrgInstance({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      id,
      atPeriodEnd: body?.atPeriodEnd,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Delete(':id')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async discardDraft(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.vpsService.deleteDraftOrder(auth.organizationId!, auth.userId, id);
  }

  @ApiBearerAuth()
  @Post(':id/paypal-order')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createPayPalOrder(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Req() req: AuthedRequest) {
    return this.vpsService.createPayPalOrderForVps({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      vpsId: id,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Post(':id/charge-saved-card')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async chargeSavedCard(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { paymentMethodId?: string },
  ) {
    return this.vpsService.chargeSavedCardForVps({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      vpsId: id,
      paymentMethodId: body?.paymentMethodId,
    });
  }

  @ApiBearerAuth()
  @Post(':id/backup-addon/paypal-order')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async createBackupAddonPayPalOrder(@CurrentAuth() auth: AuthContext, @Param('id') id: string, @Req() req: AuthedRequest) {
    return this.vpsService.createPayPalOrderForBackupAddon({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      vpsId: id,
      ipAddress: req.ip,
      requestId: req.requestId,
    });
  }

  @ApiBearerAuth()
  @Post(':id/backup-addon/charge-saved-card')
  @RequireOrg()
  @RequirePermissions('billing:write')
  @HttpCode(HttpStatus.OK)
  async chargeSavedCardForBackupAddon(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { paymentMethodId?: string },
  ) {
    return this.vpsService.chargeSavedCardForBackupAddon({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      vpsId: id,
      paymentMethodId: body?.paymentMethodId,
    });
  }

  @ApiBearerAuth()
  @Patch(':id/backup-addon')
  @RequireOrg()
  @RequirePermissions('billing:write')
  async updateBackupAddon(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: { autoRenew?: boolean; cancelAtPeriodEnd?: boolean },
  ) {
    return this.vpsService.updateBackupAddon({
      organizationId: auth.organizationId!,
      actorId: auth.userId,
      vpsId: id,
      autoRenew: body?.autoRenew,
      cancelAtPeriodEnd: body?.cancelAtPeriodEnd,
    });
  }
}
