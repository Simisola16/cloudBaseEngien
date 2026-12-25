-- Rename legacy Vultr columns on VpsPlan and VpsInstance to Contabo-native column names (idempotent, zero data loss)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'VpsPlan' AND column_name = 'vultrPlanId'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'VpsPlan' AND column_name = 'contaboProductId'
  ) THEN
    ALTER TABLE "VpsPlan" RENAME COLUMN "vultrPlanId" TO "contaboProductId";
  END IF;

  UPDATE "VpsPlan" SET "contaboProductId" = 'V153' WHERE LOWER("contaboProductId") IN ('vc2-1c-1gb', 'vc2-1c-2gb', 'vc2-2c-4gb', 'vc2-4c-8gb');
  UPDATE "VpsPlan" SET "contaboProductId" = 'V155' WHERE LOWER("contaboProductId") = 'vc2-6c-16gb';
  UPDATE "VpsPlan" SET "contaboProductId" = 'V156' WHERE LOWER("contaboProductId") = 'vc2-8c-32gb';
  UPDATE "VpsPlan" SET "contaboProductId" = 'V157' WHERE LOWER("contaboProductId") = 'vc2-16c-64gb';

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'VpsInstance' AND column_name = 'vultrInstanceId'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'VpsInstance' AND column_name = 'contaboInstanceId'
  ) THEN
    ALTER TABLE "VpsInstance" RENAME COLUMN "vultrInstanceId" TO "contaboInstanceId";
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'VpsInstance_vultrInstanceId_key'
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'VpsInstance_contaboInstanceId_key'
  ) THEN
    ALTER INDEX "VpsInstance_vultrInstanceId_key" RENAME TO "VpsInstance_contaboInstanceId_key";
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'VpsInstance' AND column_name = 'contaboImageId'
  ) THEN
    ALTER TABLE "VpsInstance" ADD COLUMN "contaboImageId" TEXT;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'VpsInstance' AND column_name = 'vultrOsId'
  ) THEN
    ALTER TABLE "VpsInstance" DROP COLUMN "vultrOsId";
  END IF;
END $$;
