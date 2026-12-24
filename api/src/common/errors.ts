import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ZodError } from 'zod';
import { ProviderError } from '@cloudbase/providers';
import { BillingProviderUnconfiguredError, FlutterwaveBillingError, PayPalBillingError, WebhookSignatureError } from '@cloudbase/billing';
import { logger } from '../telemetry';

export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = HttpStatus.BAD_REQUEST,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

const PROVIDER_STATUS: Record<string, number> = {
  PROVIDER_UNCONFIGURED: HttpStatus.CONFLICT,
  CAPABILITY_UNSUPPORTED: HttpStatus.CONFLICT,
  PROVIDER_AUTH_FAILED: HttpStatus.BAD_GATEWAY,
  PROVIDER_RATE_LIMITED: HttpStatus.TOO_MANY_REQUESTS,
  PROVIDER_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
  PROVIDER_TIMEOUT: HttpStatus.GATEWAY_TIMEOUT,
  PROVIDER_QUOTA_EXCEEDED: HttpStatus.CONFLICT,
  PROVIDER_INVALID_REQUEST: HttpStatus.BAD_REQUEST,
  PROVIDER_NOT_FOUND: HttpStatus.NOT_FOUND,
  PROVIDER_CONFLICT: HttpStatus.CONFLICT,
  PROVIDER_UNKNOWN: HttpStatus.BAD_GATEWAY,
};

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request & { requestId?: string }>();
    const requestId = request?.requestId ?? 'unknown';

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_ERROR';
    let message = 'An unexpected error occurred.';
    let details: unknown = undefined;

    if (exception instanceof AppError) {
      status = exception.statusCode;
      code = exception.code;
      message = exception.message;
      details = exception.details;
    } else if (exception instanceof ProviderError) {
      status = PROVIDER_STATUS[exception.code] ?? HttpStatus.BAD_GATEWAY;
      code = exception.code;
      message = exception.message;
    } else if (exception instanceof BillingProviderUnconfiguredError) {
      status = HttpStatus.SERVICE_UNAVAILABLE;
      code = exception.code;
      message = exception.message;
    } else if (exception instanceof FlutterwaveBillingError) {
      status = exception.statusCode;
      code = exception.code;
      message = exception.message;
    } else if (exception instanceof PayPalBillingError) {
      status = exception.statusCode;
      code = exception.code;
      message = exception.message;
    } else if (exception instanceof WebhookSignatureError) {
      status = HttpStatus.BAD_REQUEST;
      code = exception.code;
      message = exception.message;
    } else if (exception instanceof ZodError) {
      status = HttpStatus.BAD_REQUEST;
      code = 'VALIDATION_FAILED';
      const issueMessages = exception.issues.map((i) => {
        const field = i.path.join('.');
        return field ? `${field}: ${i.message}` : i.message;
      });
      message = issueMessages.join('. ') || 'Request validation failed.';
      details = exception.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      if (status === HttpStatus.TOO_MANY_REQUESTS) {
        code = 'RATE_LIMITED';
        message = 'Too many requests. Please try again shortly.';
      } else if (typeof body === 'string') {
        code = status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'REQUEST_ERROR';
        message = body;
      } else if (body && typeof body === 'object') {
        const obj = body as Record<string, unknown>;
        code = typeof obj.code === 'string' ? obj.code : status === 400 ? 'VALIDATION_FAILED' : 'REQUEST_ERROR';
        message = Array.isArray(obj.message) ? obj.message.join('; ') : String(obj.message ?? exception.message);
        if (Array.isArray(obj.message)) details = obj.message;
      }
    } else {
      if (process.env.DEBUG_ERRORS === 'true') console.error('[GlobalExceptionFilter]', exception);
      logger.error({ requestId, err: exception instanceof Error ? exception.message : String(exception) }, 'Unhandled exception');
    }

    response.status(status).json({
      error: { code, message, ...(details !== undefined ? { details } : {}) },
      meta: { requestId },
    });
  }
}
