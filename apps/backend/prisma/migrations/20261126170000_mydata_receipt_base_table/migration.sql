-- The myDATA fiscal-receipt table.
--
-- This migration was missing from the repository: the MyDataReceipt model has
-- been in schema.prisma since the Greek integration, but no migration ever
-- created it. The later migration 20261126180000_mydata_refund_document_type
-- ALTERs this table, so on a database built only from these migrations it
-- failed with:
--     ERROR: relation "MyDataReceipt" does not exist   (SQLSTATE 42P01)
-- which is what broke CI step "Prisma client + migrations + seed".
--
-- Reconstructed from the model as it stood before that ALTER: the three
-- columns the later migration adds (documentType, refundId, originalReceiptId)
-- are deliberately absent here, so the pair applies in order.
--
-- Written with IF NOT EXISTS: a database that was previously built with
-- `prisma db push` already has the table, and this must not fail on it.

DO $$ BEGIN
  CREATE TYPE "MyDataReceiptStatus" AS ENUM ('PENDING', 'SUBMITTED', 'FAILED', 'CANCELLED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "MyDataReceipt" (
  "id"                       TEXT NOT NULL,
  "orderId"                  TEXT NOT NULL,
  "orderNumber"              TEXT NOT NULL,
  "branchId"                 TEXT NOT NULL,
  "receiptCase"              BIGINT NOT NULL DEFAULT 0,
  "amounts"                  TEXT NOT NULL,
  "chargeItems"              TEXT NOT NULL,
  "payItems"                 TEXT NOT NULL,
  "tableArea"                TEXT,
  "totalAmount"              DECIMAL(65,30) NOT NULL,
  "status"                   "MyDataReceiptStatus" NOT NULL DEFAULT 'PENDING',
  "sandbox"                  BOOLEAN NOT NULL DEFAULT false,
  "cbReceiptMoment"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "mark"                     TEXT,
  "uid"                      TEXT,
  "authenticationCode"       TEXT,
  "uniqueDocumentIdentifier" TEXT,
  "qrCodeUrl"                TEXT,
  "ftReceiptNumber"          INTEGER,
  "ftTimestamp"              TIMESTAMP(3),
  "ftHash"                   TEXT,
  "transmissionFailure"      BOOLEAN NOT NULL DEFAULT false,
  "providerFooter"           TEXT,
  "submittedAt"              TIMESTAMP(3),
  "cancelMark"               TEXT,
  "cancelledAt"              TIMESTAMP(3),
  "retryCount"               INTEGER NOT NULL DEFAULT 0,
  "lastError"                TEXT,
  "createdAt"                TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"                TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MyDataReceipt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "MyDataReceipt_branchId_status_idx" ON "MyDataReceipt"("branchId", "status");
CREATE INDEX IF NOT EXISTS "MyDataReceipt_orderId_createdAt_idx" ON "MyDataReceipt"("orderId", "createdAt");
CREATE INDEX IF NOT EXISTS "MyDataReceipt_createdAt_idx" ON "MyDataReceipt"("createdAt");
