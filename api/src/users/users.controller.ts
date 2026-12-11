import { Body, Controller, HttpStatus, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { hashPassword, verifyPassword } from '@cloudbase/auth';
import { passwordSchema } from '@cloudbase/shared';
import { CurrentAuth, type AuthContext } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';
import { AppError } from '../common/errors';

@ApiTags('Users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(private readonly prisma: PrismaService) {}

  @Patch('me')
  async updateProfile(@CurrentAuth() auth: AuthContext, @Body() body: { name?: string }) {
    const name = body?.name?.trim();
    if (!name || name.length > 100) {
      throw new AppError('VALIDATION_FAILED', 'Name must be between 1 and 100 characters.', HttpStatus.BAD_REQUEST);
    }
    const user = await this.prisma.user.update({ where: { id: auth.userId }, data: { name } });
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      mfaEnabled: user.mfaEnabled,
      emailVerified: Boolean(user.emailVerifiedAt),
      createdAt: user.createdAt,
    };
  }

  @Post('me/password')
  async changePassword(@CurrentAuth() auth: AuthContext, @Body() body: { currentPassword: string; newPassword: string }) {
    passwordSchema.parse(body?.newPassword);
    const user = await this.prisma.user.findUnique({ where: { id: auth.userId } });
    if (!user?.passwordHash || !(await verifyPassword(body.currentPassword ?? '', user.passwordHash))) {
      throw new AppError('UNAUTHENTICATED', 'Current password is incorrect.', HttpStatus.UNAUTHORIZED);
    }
    const nextHash = await hashPassword(body.newPassword, 12);
    await this.prisma.user.update({ where: { id: user.id }, data: { passwordHash: nextHash } });
    return { changed: true };
  }
}
