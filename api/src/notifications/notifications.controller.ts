import { Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentAuth, type AuthContext } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';

@ApiTags('Notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@CurrentAuth() auth: AuthContext) {
    return this.prisma.notification.findMany({
      where: {
        OR: [
          { userId: auth.userId },
          ...(auth.organizationId ? [{ organizationId: auth.organizationId }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  @Post(':id/read')
  async markRead(@CurrentAuth() auth: AuthContext, @Param('id') id: string) {
    await this.prisma.notification.updateMany({
      where: {
        id,
        OR: [
          { userId: auth.userId },
          ...(auth.organizationId ? [{ organizationId: auth.organizationId }] : []),
        ],
      },
      data: { readAt: new Date() },
    });
    return { read: true };
  }

  @Post('read-all')
  async markAllRead(@CurrentAuth() auth: AuthContext) {
    await this.prisma.notification.updateMany({
      where: {
        readAt: null,
        OR: [
          { userId: auth.userId },
          ...(auth.organizationId ? [{ organizationId: auth.organizationId }] : []),
        ],
      },
      data: { readAt: new Date() },
    });
    return { read: true };
  }
}
