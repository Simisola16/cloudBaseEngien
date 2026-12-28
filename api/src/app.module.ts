import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { PrismaService } from './common/prisma.service';
import { AppConfigService } from './common/config.service';
import { QueueService } from './common/queue.service';
import { ProviderRuntimeService } from './common/provider-runtime.service';
import { DualAuthGuard } from './common/auth.guard';
import { GlobalExceptionFilter } from './common/errors';
import { RequestIdMiddleware, ResponseEnvelopeInterceptor } from './common/envelope';
import { AuditService } from './audit/audit.service';
import { AuditController } from './audit/audit.controller';
import { NotificationsService } from './notifications/notifications.service';
import { NotificationsController } from './notifications/notifications.controller';
import { PushService } from './notifications/push.service';
import { PushController } from './notifications/push.controller';
import { EmailService } from './notifications/email.service';
import { InvoicePdfService } from './billing/invoice-pdf.service';
import { AuthService } from './auth/auth.service';
import { AuthController } from './auth/auth.controller';
import { UsersController } from './users/users.controller';
import { OrganizationsController } from './organizations/organizations.controller';
import { ProvidersService } from './providers/providers.service';
import { ProvidersController } from './providers/providers.controller';
import { ProvisioningService } from './provisioning/provisioning.service';
import { ProvisioningController } from './provisioning/provisioning.controller';
import { DatabasesController } from './databases/databases.controller';
import { BackupsController } from './backups/backups.controller';
import { StorageController } from './storage/storage.controller';
import { ApiKeysController } from './api-keys/api-keys.controller';
import { SubscriptionsController } from './subscriptions/subscriptions.controller';
import { BillingService } from './billing/billing.service';
import { AutoBillingService } from './billing/auto-billing.service';
import { BillingController } from './billing/billing.controller';
import { UsageController } from './usage/usage.controller';
import { MonitoringController } from './monitoring/monitoring.controller';
import { SupportController } from './support/support.controller';
import { AdminController } from './admin/admin.controller';
import { AssistantService } from './assistant/assistant.service';
import { AssistantController } from './assistant/assistant.controller';
import { PresenceService } from './presence/presence.service';
import { PresenceController } from './presence/presence.controller';
import { VpsService } from './vps/vps.service';
import { VpsController } from './vps/vps.controller';
import { VpsAdminController } from './vps/vps-admin.controller';

@Module({
  imports: [
    ThrottlerModule.forRoot([
      {
        ttl: 60_000,
        limit: process.env.APP_ENV === 'test' ? 10_000 : 120,
      },
    ]),
  ],
  controllers: [
    AuthController,
    UsersController,
    OrganizationsController,
    ProvidersController,
    ProvisioningController,
    DatabasesController,
    BackupsController,
    StorageController,
    ApiKeysController,
    SubscriptionsController,
    BillingController,
    UsageController,
    MonitoringController,
    SupportController,
    NotificationsController,
    PushController,
    AuditController,
    AdminController,
    AssistantController,
    PresenceController,
    VpsController,
    VpsAdminController,
  ],
  providers: [
    AppConfigService,
    PrismaService,
    QueueService,
    ProviderRuntimeService,
    AuditService,
    PushService,
    NotificationsService,
    EmailService,
    InvoicePdfService,
    AuthService,
    ProvidersService,
    ProvisioningService,
    BillingService,
    VpsService,
    AutoBillingService,
    AssistantService,
    PresenceService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: DualAuthGuard },
    { provide: APP_INTERCEPTOR, useClass: ResponseEnvelopeInterceptor },
    { provide: APP_FILTER, useClass: GlobalExceptionFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
