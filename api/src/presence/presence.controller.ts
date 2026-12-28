import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { UserRole } from '@cloudbase/shared';
import {
  CurrentAuth,
  Public,
  RequirePermissions,
  RequireRoles,
  type AuthContext,
  type AuthedRequest,
} from '../common/auth.guard';
import { PresenceService, type HeartbeatInput, type VisitorHeartbeatInput } from './presence.service';

@ApiTags('Presence & Real-Time Locations')
@ApiBearerAuth()
@Controller()
export class PresenceController {
  constructor(private readonly presence: PresenceService) {}

  @Post('presence/heartbeat')
  @HttpCode(HttpStatus.OK)
  async heartbeat(
    @CurrentAuth() auth: AuthContext,
    @Body() body: HeartbeatInput,
    @Req() req: AuthedRequest,
  ) {
    // Never overwrite a client's real IP / geolocation when an admin is impersonating their dashboard
    if (auth.impersonatedBy) {
      return { ok: true, skipped: true };
    }
    return this.presence.recordHeartbeat(auth.userId, auth.sessionId, body ?? {}, {
      ip: req.ip,
      userAgent: req.header('user-agent'),
      headers: req.headers,
    });
  }

  @Public()
  @Post('presence/visitor-heartbeat')
  @HttpCode(HttpStatus.OK)
  async visitorHeartbeat(@Body() body: VisitorHeartbeatInput, @Req() req: AuthedRequest) {
    return this.presence.recordVisitorHeartbeat(body ?? {}, {
      ip: req.ip,
      userAgent: req.header('user-agent'),
      headers: req.headers,
    });
  }

  @Get('admin/locations')
  @RequireRoles(UserRole.SUPPORT_AGENT, UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:read')
  async listLocations() {
    return this.presence.getLiveLocationsSnapshot();
  }

  /**
   * Real-time Server-Sent Events (SSE) stream for the Private Admin Portal.
   * Streams fresh client locations whenever a client sends a heartbeat and ticks every 10s
   * so ONLINE -> IDLE -> OFFLINE transitions update live.
   */
  @Get('admin/locations/stream')
  @RequireRoles(UserRole.SUPPORT_AGENT, UserRole.PLATFORM_ADMIN, UserRole.SUPER_ADMIN)
  @RequirePermissions('admin:read')
  async streamLocations(@Req() req: AuthedRequest, @Res() res: Response) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let pendingTimer: NodeJS.Timeout | null = null;

    const pushSnapshot = async () => {
      if (closed) return;
      try {
        const snapshot = await this.presence.getLiveLocationsSnapshot();
        if (!closed) {
          res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
        }
      } catch {
        // Ignore transient write errors on closing stream
      }
    };

    const schedulePush = () => {
      if (closed || pendingTimer) return;
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        void pushSnapshot();
      }, 250);
    };

    await pushSnapshot();

    const unsubscribe = this.presence.onUpdate(schedulePush);
    const tickInterval = setInterval(() => {
      void pushSnapshot();
    }, 10_000);
    const keepaliveInterval = setInterval(() => {
      if (!closed) res.write(': keepalive\n\n');
    }, 25_000);

    req.on('close', () => {
      closed = true;
      unsubscribe();
      clearInterval(tickInterval);
      clearInterval(keepaliveInterval);
      if (pendingTimer) clearTimeout(pendingTimer);
      res.end();
    });
  }
}
