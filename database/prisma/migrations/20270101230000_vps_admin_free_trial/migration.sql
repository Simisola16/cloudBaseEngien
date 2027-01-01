-- Admin-granted Free Trial Cloud VPS servers (auto-convert to paid on the default saved card at trial end)
ALTER TABLE "VpsInstance" ADD COLUMN IF NOT EXISTS "isTrial" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "VpsInstance" ADD COLUMN IF NOT EXISTS "trialStartedAt" TIMESTAMP(3);
ALTER TABLE "VpsInstance" ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);
ALTER TABLE "VpsInstance" ADD COLUMN IF NOT EXISTS "trialReminderSentAt" TIMESTAMP(3);
ALTER TABLE "VpsInstance" ADD COLUMN IF NOT EXISTS "trialGrantedById" TEXT;

CREATE INDEX IF NOT EXISTS "VpsInstance_isTrial_trialEndsAt_idx" ON "VpsInstance"("isTrial", "trialEndsAt");
