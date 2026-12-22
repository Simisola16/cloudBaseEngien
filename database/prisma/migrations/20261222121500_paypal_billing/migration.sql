-- Add PayPal USD product & billing plan columns and set PAYPAL as default payment provider
ALTER TABLE "SubscriptionPlan"
  ADD COLUMN IF NOT EXISTS "paypalProductId" TEXT,
  ADD COLUMN IF NOT EXISTS "paypalMonthlyPlanId" TEXT,
  ADD COLUMN IF NOT EXISTS "paypalAnnualPlanId" TEXT;

ALTER TABLE "Subscription"
  ALTER COLUMN "paymentProvider" SET DEFAULT 'PAYPAL';

ALTER TABLE "Payment"
  ALTER COLUMN "paymentProvider" SET DEFAULT 'PAYPAL';
