-- KassenSichV (Germany): one row per fiscalised business case, signed by
-- fiskaltrust.Middleware. A sale and its refund are two documents; a correction
-- is never an edit of the original (KassenSichV forbids that).

CREATE TYPE "FtReceiptStatus" AS ENUM ('PENDING', 'SUBMITTED', 'FAILED');
CREATE TYPE "FtReceiptDocumentType" AS ENUM ('SALE', 'REFUND');

CREATE TABLE "FtReceipt" (
  "id"                     TEXT NOT NULL,
  "orderId"                TEXT NOT NULL,
  "orderNumber"            TEXT NOT NULL,
  "branchId"               TEXT NOT NULL,
  "documentType"           "FtReceiptDocumentType" NOT NULL DEFAULT 'SALE',
  -- Set on REFUND rows only. Unique index = idempotency guard: a retried
  -- refund cannot fiscalise twice.
  "refundId"               TEXT,
  "originalReceiptId"      TEXT,
  "receiptCase"            BIGINT NOT NULL,
  "chargeItems"            TEXT NOT NULL,
  "payItems"               TEXT NOT NULL,
  "totalAmount"            DECIMAL(12,2) NOT NULL,
  "currency"               TEXT NOT NULL DEFAULT 'EUR',
  "cbReceiptMoment"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "status"                 "FtReceiptStatus" NOT NULL DEFAULT 'PENDING',
  "sandbox"                BOOLEAN NOT NULL DEFAULT false,
  "ftReceiptIdentification" TEXT,
  "ftReceiptNumber"        TEXT,
  "ftReceiptMoment"        TIMESTAMP(3),
  "ftReceiptHash"          TEXT,
  "qrCodeData"             TEXT,
  "tseSerial"              TEXT,
  "tseStartTime"           TIMESTAMP(3),
  "signatureCounter"       TEXT,
  "transactionNumber"      TEXT,
  "retryCount"             INTEGER NOT NULL DEFAULT 0,
  "lastError"              TEXT,
  "submittedAt"            TIMESTAMP(3),
  "createdAt"              TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"              TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FtReceipt_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FtReceipt_refundId_key" ON "FtReceipt"("refundId");
CREATE INDEX "FtReceipt_branchId_status_idx" ON "FtReceipt"("branchId", "status");
CREATE INDEX "FtReceipt_orderId_createdAt_idx" ON "FtReceipt"("orderId", "createdAt");
CREATE INDEX "FtReceipt_createdAt_idx" ON "FtReceipt"("createdAt");
