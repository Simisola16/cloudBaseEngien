-- Add Flutterwave USD payment plan, subscription, invoice, and transaction columns
ALTER TABLE "SubscriptionPlan"
  ADD COLUMN IF NOT EXISTS "flutterwaveMonthlyPlanId" TEXT,
  ADD COLUMN IF NOT EXISTS "flutterwaveAnnualPlanId" TEXT;

ALTER TABLE "Subscription"
  ADD COLUMN IF NOT EXISTS "paymentProvider" TEXT NOT NULL DEFAULT 'FLUTTERWAVE',
  ADD COLUMN IF NOT EXISTS "externalSubscriptionId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Subscription_externalSubscriptionId_key" ON "Subscription"("externalSubscriptionId");

ALTER TABLE "Invoice"
  ADD COLUMN IF NOT EXISTS "externalInvoiceId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_externalInvoiceId_key" ON "Invoice"("externalInvoiceId");

ALTER TABLE "Payment"
  ADD COLUMN IF NOT EXISTS "paymentProvider" TEXT NOT NULL DEFAULT 'FLUTTERWAVE',
  ADD COLUMN IF NOT EXISTS "externalTransactionId" TEXT,
  ADD COLUMN IF NOT EXISTS "txRef" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Payment_externalTransactionId_key" ON "Payment"("externalTransactionId");
CREATE UNIQUE INDEX IF NOT EXISTS "Payment_txRef_key" ON "Payment"("txRef");
