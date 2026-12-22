-- Add DAILY and WEEKLY recurring billing intervals, Organization auto-pay preferences,
-- PaymentMethod card vault table (tokenized/masked only, never raw PAN/CVV),
-- and short-cycle testing plan columns on SubscriptionPlan & Subscription.

ALTER TYPE "BillingInterval" ADD VALUE IF NOT EXISTS 'DAILY';
ALTER TYPE "BillingInterval" ADD VALUE IF NOT EXISTS 'WEEKLY';

DO $$ BEGIN
  CREATE TYPE "PaymentMethodStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'REMOVED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

ALTER TABLE "Organization"
  ADD COLUMN IF NOT EXISTS "autoPayEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "billingEmail" TEXT;

ALTER TABLE "SubscriptionPlan"
  ADD COLUMN IF NOT EXISTS "dailyPriceCents" INTEGER,
  ADD COLUMN IF NOT EXISTS "weeklyPriceCents" INTEGER,
  ADD COLUMN IF NOT EXISTS "paypalDailyPlanId" TEXT,
  ADD COLUMN IF NOT EXISTS "paypalWeeklyPlanId" TEXT;

CREATE TABLE IF NOT EXISTS "PaymentMethod" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "createdById" TEXT,
  "provider" TEXT NOT NULL DEFAULT 'PAYPAL',
  "type" TEXT NOT NULL DEFAULT 'CARD',
  "vaultTokenId" TEXT,
  "providerCustomerId" TEXT,
  "cardholderName" TEXT,
  "brand" TEXT NOT NULL DEFAULT 'CARD',
  "last4" TEXT NOT NULL,
  "expiryMonth" INTEGER,
  "expiryYear" INTEGER,
  "billingCountry" TEXT,
  "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "autoChargeReady" BOOLEAN NOT NULL DEFAULT false,
  "status" "PaymentMethodStatus" NOT NULL DEFAULT 'ACTIVE',
  "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "removedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaymentMethod_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "PaymentMethod_organizationId_status_isDefault_idx"
  ON "PaymentMethod"("organizationId", "status", "isDefault");

DO $$ BEGIN
  ALTER TABLE "PaymentMethod"
    ADD CONSTRAINT "PaymentMethod_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

ALTER TABLE "Subscription"
  ADD COLUMN IF NOT EXISTS "autoRenew" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "paymentMethodId" TEXT,
  ADD COLUMN IF NOT EXISTS "lastAutoChargeAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastAutoChargeError" TEXT;

DO $$ BEGIN
  ALTER TABLE "Subscription"
    ADD CONSTRAINT "Subscription_paymentMethodId_fkey"
    FOREIGN KEY ("paymentMethodId") REFERENCES "PaymentMethod"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
