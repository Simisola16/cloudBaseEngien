import { CallHandler, ExecutionContext, Injectable, NestInterceptor, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { map, Observable } from 'rxjs';
import type { PaginationMeta } from '@cloudbase/shared';

export interface PaginatedPayload<T> {
  __paginated: true;
  data: T;
  pagination: PaginationMeta;
}

export function paginated<T>(data: T, pagination: PaginationMeta): PaginatedPayload<T> {
  return { __paginated: true, data, pagination };
}

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  use(req: Request & { requestId?: string }, res: Response, next: NextFunction): void {
    const incoming = req.header('x-request-id');
    const requestId = incoming && incoming.length <= 128 ? incoming : randomUUID();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  }
}

function normalizeJsonSafe(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(normalizeJsonSafe);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeJsonSafe(v);
    }
    return out;
  }
  return value;
}

@Injectable()
export class ResponseEnvelopeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request & { requestId?: string; path?: string }>();
    // Keep /health and OpenAPI JSON raw
    if (req?.path === '/health' || req?.path?.startsWith('/docs')) {
      return next.handle();
    }
    const requestId = req?.requestId ?? 'unknown';
    return next.handle().pipe(
      map((payload) => {
        if (payload && typeof payload === 'object' && '__paginated' in payload) {
          const p = payload as PaginatedPayload<unknown>;
          return { data: normalizeJsonSafe(p.data), meta: { requestId, pagination: p.pagination } };
        }
        return { data: normalizeJsonSafe(payload), meta: { requestId } };
      }),
    );
  }
}
