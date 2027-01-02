-- Update default VPS backup add-on price to $11.00 USD (1100 cents)
ALTER TABLE "VpsInstance"
  ALTER COLUMN "backupPriceCents" SET DEFAULT 1100;

UPDATE "VpsInstance"
SET "backupPriceCents" = 1100
WHERE "backupEnabled" = false AND "backupPriceCents" = 100;
