-- Stage 2 follow-up: structured seller data on Branch for the XRechnung
-- CII writer (BT-27..BT-40, BT-31, BT-34, BG-16). All nullable: a branch
-- without B2B invoicing has none of these.

ALTER TABLE "branches"
  ADD COLUMN "invoiceStreet" TEXT,
  ADD COLUMN "invoiceCity"   TEXT,
  ADD COLUMN "invoiceZip"    TEXT,
  ADD COLUMN "invoiceVatId"  TEXT,
  ADD COLUMN "invoiceEmail"  TEXT,
  ADD COLUMN "invoiceIban"   TEXT;
