-- KassenSichV: the Tagesabschluss (daily closing, ftReceiptCase …0007) is its
-- own document class, not a sale. Storing it as 'SALE' misclassified the
-- document for DSFinV-K grouping and broke the idempotency lookup, which
-- searched on documentType and could never match a closing receipt.
ALTER TYPE "FtReceiptDocumentType" ADD VALUE IF NOT EXISTS 'DAILY_CLOSING';
