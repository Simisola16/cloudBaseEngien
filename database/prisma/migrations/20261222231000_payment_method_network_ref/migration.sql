-- Store Visa/Mastercard initial CIT network_transaction_reference on PaymentMethod
-- for high-approval subsequent merchant-initiated (MIT) automatic recurring card debits.
ALTER TABLE "PaymentMethod"
  ADD COLUMN IF NOT EXISTS "networkTxId" TEXT,
  ADD COLUMN IF NOT EXISTS "networkTxNetwork" TEXT,
  ADD COLUMN IF NOT EXISTS "networkTxDate" TEXT;
