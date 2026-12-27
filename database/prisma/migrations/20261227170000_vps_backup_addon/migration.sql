-- Add Automated Cloud VPS Backup add-on ($30/mo per VPS) columns to VpsInstance
ALTER TABLE "VpsInstance"
  ADD COLUMN IF NOT EXISTS "backupEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "backupPriceCents" INTEGER NOT NULL DEFAULT 3000,
  ADD COLUMN IF NOT EXISTS "backupPeriodStart" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "backupPeriodEnd" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "backupAutoRenew" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "backupCancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "backupPurchasedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "backupLastOrderId" TEXT,
  ADD COLUMN IF NOT EXISTS "backupLastCaptureId" TEXT,
  ADD COLUMN IF NOT EXISTS "backupLastAutoChargeAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "backupLastChargeError" TEXT;
