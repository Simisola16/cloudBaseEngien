-- Automated Cloud VPS Hosting (Vultr API v2 backed, Linux & Windows)
DO $$ BEGIN
  CREATE TYPE "VpsStatus" AS ENUM (
    'PENDING_PAYMENT',
    'PROVISIONING',
    'ACTIVE',
    'STOPPED',
    'REINSTALLING',
    'SUSPENDED',
    'CANCELED',
    'FAILED'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "VpsOsFamily" AS ENUM ('LINUX', 'WINDOWS');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "VpsPlan" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "vultrPlanId" TEXT NOT NULL,
  "vcpu" INTEGER NOT NULL,
  "ramMb" INTEGER NOT NULL,
  "diskGb" INTEGER NOT NULL,
  "bandwidthGb" INTEGER NOT NULL,
  "monthlyPriceCents" INTEGER NOT NULL,
  "windowsMonthlyPriceCents" INTEGER,
  "estimatedCostCents" INTEGER NOT NULL DEFAULT 0,
  "estimatedWindowsCostCents" INTEGER,
  "highlights" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isPublic" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "VpsPlan_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "VpsPlan_code_key" ON "VpsPlan"("code");
CREATE INDEX IF NOT EXISTS "VpsPlan_isActive_isPublic_sortOrder_idx" ON "VpsPlan"("isActive", "isPublic", "sortOrder");

CREATE TABLE IF NOT EXISTS "VpsInstance" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "planId" TEXT NOT NULL,
  "createdById" TEXT,
  "label" TEXT NOT NULL,
  "hostname" TEXT NOT NULL,
  "osCode" TEXT NOT NULL,
  "osName" TEXT NOT NULL,
  "osFamily" "VpsOsFamily" NOT NULL DEFAULT 'LINUX',
  "vultrOsId" INTEGER,
  "regionCode" TEXT NOT NULL,
  "regionName" TEXT NOT NULL,
  "vultrInstanceId" TEXT,
  "status" "VpsStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
  "statusMessage" TEXT,
  "mainIp" TEXT,
  "adminUsername" TEXT,
  "encryptedPassword" TEXT,
  "connectPort" INTEGER NOT NULL DEFAULT 22,
  "priceCents" INTEGER NOT NULL,
  "estimatedCostCents" INTEGER NOT NULL DEFAULT 0,
  "paidAmountCents" INTEGER NOT NULL DEFAULT 0,
  "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3),
  "autoRenew" BOOLEAN NOT NULL DEFAULT true,
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "canceledAt" TIMESTAMP(3),
  "pastDueSince" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3),
  "paymentMethodId" TEXT,
  "paymentRetryCount" INTEGER NOT NULL DEFAULT 0,
  "lastAutoChargeAt" TIMESTAMP(3),
  "lastChargeError" TEXT,
  "provisionAttempts" INTEGER NOT NULL DEFAULT 0,
  "lastOrderId" TEXT,
  "lastCaptureId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "VpsInstance_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "VpsInstance_vultrInstanceId_key" ON "VpsInstance"("vultrInstanceId");
CREATE INDEX IF NOT EXISTS "VpsInstance_organizationId_status_idx" ON "VpsInstance"("organizationId", "status");
CREATE INDEX IF NOT EXISTS "VpsInstance_status_currentPeriodEnd_idx" ON "VpsInstance"("status", "currentPeriodEnd");
CREATE INDEX IF NOT EXISTS "VpsInstance_planId_idx" ON "VpsInstance"("planId");

DO $$ BEGIN
  ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_planId_fkey"
    FOREIGN KEY ("planId") REFERENCES "VpsPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_createdById_fkey"
    FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "VpsInstance" ADD CONSTRAINT "VpsInstance_paymentMethodId_fkey"
    FOREIGN KEY ("paymentMethodId") REFERENCES "PaymentMethod"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
