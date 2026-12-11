import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@cloudbase/shared';
import {
  CurrentAuth,
  Public,
  RequirePermissions,
  RequireRoles,
  type AuthContext,
} from '../common/auth.guard';
import { AssistantService } from './assistant.service';

@ApiTags('AI Assistant')
@Controller()
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Public()
  @Get('assistant/suggestions')
  getSuggestions() {
    return this.assistant.getSuggestions();
  }

  @Public()
  @Post('assistant/chat')
  @HttpCode(HttpStatus.OK)
  async chat(@Body() body: { message: string }) {
    return this.assistant.chat(body?.message);
  }

  @ApiBearerAuth()
  @RequireRoles(UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:read')
  @Get('admin/assistant/knowledge')
  async listKnowledge() {
    return this.assistant.listKnowledge();
  }

  @ApiBearerAuth()
  @RequireRoles(UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:write')
  @Post('admin/assistant/train')
  async train(
    @CurrentAuth() auth: AuthContext,
    @Body()
    body: {
      id?: string;
      title: string;
      category?: string;
      keywords?: string[];
      answer: string;
      sourceTitle?: string;
      sourceHref?: string;
    },
  ) {
    return this.assistant.trainDocument(auth.userId, body);
  }

  @ApiBearerAuth()
  @RequireRoles(UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:write')
  @Delete('admin/assistant/knowledge/:id')
  async deleteDoc(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    return this.assistant.deleteCustomDocument(auth.userId, id);
  }
}
