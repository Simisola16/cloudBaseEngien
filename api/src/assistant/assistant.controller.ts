import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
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

@ApiTags('Orbito AI Assistant')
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
  async chat(
    @Body() body: { message: string; isAuthenticated?: boolean },
    @Headers('authorization') authHeader?: string,
    @Headers('x-organization-id') orgHeader?: string,
  ) {
    return this.assistant.chat(body?.message, {
      authHeader,
      orgHeader,
      isAuthenticated: body?.isAuthenticated,
    });
  }

  @Public()
  @Post('assistant/handoff')
  @HttpCode(HttpStatus.OK)
  async handoff(
    @Body()
    body: {
      email?: string;
      name?: string;
      message?: string;
      transcript?: Array<{ role: string; text: string }>;
    },
    @Headers('authorization') authHeader?: string,
    @Headers('x-organization-id') orgHeader?: string,
  ) {
    return this.assistant.requestHumanHandoff(body ?? {}, { authHeader, orgHeader });
  }

  @Public()
  @Get('assistant/agent-chat/:token')
  async getGuestAgentChat(@Param('token') token: string) {
    return this.assistant.getGuestAgentChat(token);
  }

  @Public()
  @Post('assistant/agent-chat/:token/messages')
  @HttpCode(HttpStatus.OK)
  async postGuestAgentChatMessage(@Param('token') token: string, @Body() body: { message?: string }) {
    return this.assistant.postGuestAgentChatMessage(token, body ?? {});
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
