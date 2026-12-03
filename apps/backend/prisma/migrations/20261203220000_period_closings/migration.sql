-- Month/year period closings: lock a calendar month/year per branch and
-- snapshot its figures. Table names follow the schema @@map lowercase
-- convention (see branches/users/cash_movements).

CREATE TABLE "period_closings" (
  "id"             TEXT NOT NULL,
  "branchId"       TEXT NOT NULL,
  "periodKind"     TEXT NOT NULL,
  "periodStart"    DATE NOT NULL,
  "periodEnd"      DATE NOT NULL,
  "lockedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  "netSales"       DECIMAL(12,2) NOT NULL,
  "taxCollected"   DECIMAL(12,2) NOT NULL,
  "refunds"        DECIMAL(12,2) NOT NULL,
  "totalExpenses"  DECIMAL(12,2) NOT NULL,
  "payrollCost"    DECIMAL(12,2) NOT NULL,
  "cashSales"      DECIMAL(12,2) NOT NULL DEFAULT 0,
  "cashExpenses"   DECIMAL(12,2) NOT NULL DEFAULT 0,
  "payIns"         DECIMAL(12,2) NOT NULL DEFAULT 0,
  "payouts"        DECIMAL(12,2) NOT NULL DEFAULT 0,
  "cashVariance"   DECIMAL(12,2) NOT NULL DEFAULT 0,
  "netProfit"      DECIMAL(12,2) NOT NULL,

  "note"           TEXT,
  "lockedById"     TEXT NOT NULL,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "PeriodClosing_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "period_closings_branchId_periodKind_periodStart_key" ON "period_closings"("branchId", "periodKind", "periodStart");
CREATE INDEX "period_closings_branchId_periodEnd_idx" ON "period_closings"("branchId", "periodEnd");

ALTER TABLE "period_closings" ADD CONSTRAINT "period_closings_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "period_closings" ADD CONSTRAINT "period_closings_lockedById_fkey" FOREIGN KEY ("lockedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
