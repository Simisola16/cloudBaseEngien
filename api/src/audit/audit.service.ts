import { Injectable } from '@nestjs/common';
import { redactSensitiveData } from '@cloudbase/security';
import { PrismaService } from '../common/prisma.service';

export interface AuditEntryInput {
  actorId?: string | null;
  actorType?: 'USER' | 'API_KEY' | 'SYSTEM';
  organizationId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  reason?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(entry: AuditEntryInput): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          actorId: entry.actorId ?? null,
          actorType: entry.actorType ?? 'USER',
          organizationId: entry.organizationId ?? null,
          action: entry.action,
          resourceType: entry.resourceType,
          resourceId: entry.resourceId ?? null,
          reason: entry.reason ?? null,
          ipAddress: entry.ipAddress ?? null,
          userAgent: entry.userAgent ?? null,
          requestId: entry.requestId ?? null,
          metadata: redactSensitiveData(entry.metadata ?? {}) as never,
        },
      });
    } catch {
      // Never swallow core failures, but prevent audit transport hiccups from hiding primary errors.
    }
  }
}
