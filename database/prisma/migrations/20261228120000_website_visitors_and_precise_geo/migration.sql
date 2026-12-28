-- Add high-precision geographic telemetry fields to Session
ALTER TABLE "Session" ADD COLUMN IF NOT EXISTS "district" TEXT;
ALTER TABLE "Session" ADD COLUMN IF NOT EXISTS "postalCode" TEXT;
ALTER TABLE "Session" ADD COLUMN IF NOT EXISTS "isp" TEXT;

-- Create WebsiteVisitor table for live anonymous website visitor tracking
CREATE TABLE IF NOT EXISTS "WebsiteVisitor" (
    "id" TEXT NOT NULL,
    "visitorId" TEXT NOT NULL,
    "ipAddress" TEXT,
    "country" TEXT,
    "countryCode" TEXT,
    "region" TEXT,
    "city" TEXT,
    "district" TEXT,
    "postalCode" TEXT,
    "isp" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "timezone" TEXT,
    "locationSource" TEXT,
    "accuracyMeters" DOUBLE PRECISION,
    "currentPath" TEXT,
    "landingPath" TEXT,
    "referrer" TEXT,
    "pageViews" INTEGER NOT NULL DEFAULT 1,
    "userAgent" TEXT,
    "screenSize" TEXT,
    "language" TEXT,
    "linkedUserId" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastHeartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebsiteVisitor_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "WebsiteVisitor_visitorId_key" ON "WebsiteVisitor"("visitorId");
CREATE INDEX IF NOT EXISTS "WebsiteVisitor_lastHeartbeatAt_idx" ON "WebsiteVisitor"("lastHeartbeatAt");
CREATE INDEX IF NOT EXISTS "WebsiteVisitor_countryCode_idx" ON "WebsiteVisitor"("countryCode");
CREATE INDEX IF NOT EXISTS "WebsiteVisitor_linkedUserId_idx" ON "WebsiteVisitor"("linkedUserId");
