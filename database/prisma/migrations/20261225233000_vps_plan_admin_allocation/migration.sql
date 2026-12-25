-- Admin-only upstream hardware allocation metadata on VpsPlan (never shown on customer storefront)
ALTER TABLE "VpsPlan"
  ADD COLUMN IF NOT EXISTS "allocatedVcpu" INTEGER,
  ADD COLUMN IF NOT EXISTS "allocatedRamMb" INTEGER,
  ADD COLUMN IF NOT EXISTS "allocatedDiskGb" INTEGER,
  ADD COLUMN IF NOT EXISTS "allocatedBandwidthGb" INTEGER,
  ADD COLUMN IF NOT EXISTS "allocationNote" TEXT;
