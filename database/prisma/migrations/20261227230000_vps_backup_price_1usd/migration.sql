-- Update default VPS backup add-on price to $1.00 USD (100 cents)
ALTER TABLE "VpsInstance"
  ALTER COLUMN "backupPriceCents" SET DEFAULT 100;

UPDATE "VpsInstance"
SET "backupPriceCents" = 100
WHERE "backupEnabled" = false AND "backupPriceCents" = 3000;
