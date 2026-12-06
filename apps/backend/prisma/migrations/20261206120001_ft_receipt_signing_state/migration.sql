-- Add the SIGNING state: sendPending claims rows by moving them from PENDING
-- to SIGNING before the HTTP call, so two concurrent runs (or a crash between
-- submit and record) can never produce a second TSE signature for one receipt.
ALTER TYPE "FtReceiptStatus" ADD VALUE IF NOT EXISTS 'SIGNING';
