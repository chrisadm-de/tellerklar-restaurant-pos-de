-- Mid-day cash drawer movements: money put into the till (pay-in, e.g. a
-- change fund top-up) or taken out mid-shift (payout, e.g. a safe drop).
-- Expected-cash-neutral for revenue/expense reports: a pay-in raises the
-- expected till content, a payout lowers it; neither is P&L relevant.

CREATE TABLE "cash_movements" (
CREATE TABLE "CashMovement" (
  "id"                      TEXT NOT NULL,
  "branchId"                TEXT NOT NULL,
  "businessDate"            DATE NOT NULL,
  "kind"                    TEXT NOT NULL,
  "amount"                  DECIMAL(12,2) NOT NULL,
  "reason"                  TEXT NOT NULL,
  "note"                    TEXT,
  "recordedById"            TEXT NOT NULL,
  "createdAt"               TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "clientRequestId"         TEXT,

  CONSTRAINT "CashMovement_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CashMovement_clientRequestId_key" ON "cash_movements"("clientRequestId");
CREATE INDEX "CashMovement_branchId_businessDate_idx" ON "cash_movements"("branchId", "businessDate");

ALTER TABLE "cash_movements" ADD CONSTRAINT "CashMovement_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "cash_movements" ADD CONSTRAINT "CashMovement_recordedById_fkey" FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "CashMovement_clientRequestId_key" ON "CashMovement"("clientRequestId");
CREATE INDEX "CashMovement_branchId_businessDate_idx" ON "CashMovement"("branchId", "businessDate");

ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_recordedById_fkey" FOREIGN KEY ("recordedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
