-- Add real-time client presence and geolocation telemetry to Session
ALTER TABLE "Session"
  ADD COLUMN IF NOT EXISTS "country" TEXT,
  ADD COLUMN IF NOT EXISTS "countryCode" TEXT,
  ADD COLUMN IF NOT EXISTS "region" TEXT,
  ADD COLUMN IF NOT EXISTS "city" TEXT,
  ADD COLUMN IF NOT EXISTS "latitude" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "longitude" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "timezone" TEXT,
  ADD COLUMN IF NOT EXISTS "locationSource" TEXT,
  ADD COLUMN IF NOT EXISTS "accuracyMeters" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "currentPath" TEXT,
  ADD COLUMN IF NOT EXISTS "lastHeartbeatAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Session_lastHeartbeatAt_idx" ON "Session"("lastHeartbeatAt");
