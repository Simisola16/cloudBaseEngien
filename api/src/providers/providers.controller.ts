import { Controller, Get, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public, RequirePermissions } from '../common/auth.guard';
import { ProvidersService } from './providers.service';

@ApiTags('Providers & Products')
@Controller()
export class ProvidersController {
  constructor(private readonly providersService: ProvidersService) {}

  @Public()
  @Get('products')
  async listProducts() {
    return this.providersService.listPublicProducts();
  }

  @ApiBearerAuth()
  @Get('providers')
  @RequirePermissions('providers:read')
  async listProviders() {
    return this.providersService.listProviders();
  }

  @ApiBearerAuth()
  @Get('providers/:code')
  @RequirePermissions('providers:read')
  async getProvider(@Param('code') code: string) {
    return this.providersService.getProvider(code);
  }
}
