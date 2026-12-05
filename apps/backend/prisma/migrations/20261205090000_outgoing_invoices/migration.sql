-- B2B outgoing invoices (stage 1): buyer billing data on Customer, the
-- OutgoingInvoice/Lines models, and the fiskaltrust …000C link on FtReceipt.
-- Table/column names follow the schema @@map convention (orders, customers,
-- FtReceipt keeps its PascalCase table name, unlike the mapped neighbours).

ALTER TABLE "customers"
  ADD COLUMN "billingName"        TEXT,
  ADD COLUMN "billingLine1"       TEXT,
  ADD COLUMN "billingCity"        TEXT,
  ADD COLUMN "billingZip"         TEXT,
  ADD COLUMN "billingCountryCode" TEXT,
  ADD COLUMN "billingVatId"       TEXT,
  ADD COLUMN "billingEmail"       TEXT;

CREATE TYPE "OutgoingInvoiceStatus" AS ENUM ('ISSUED', 'PAID', 'CANCELLED');

CREATE TABLE "outgoing_invoices" (
  "id"              TEXT NOT NULL,
  "branchId"        TEXT NOT NULL,
  "customerId"      TEXT NOT NULL,
  "orderId"         TEXT,
  "invoiceNumber"   TEXT NOT NULL,
  "issuedAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "dueAt"           TIMESTAMP(3) NOT NULL,

  -- Buyer snapshot at issue time (audit-stable).
  "buyerName"        TEXT NOT NULL,
  "buyerLine1"       TEXT NOT NULL,
  "buyerCity"        TEXT NOT NULL,
  "buyerZip"         TEXT NOT NULL,
  "buyerCountryCode" TEXT NOT NULL,
  "buyerVatId"       TEXT,
  "buyerEmail"       TEXT,
  "buyerReference"   TEXT,

  "currency"   TEXT NOT NULL DEFAULT 'EUR',
  "netTotal"   DECIMAL(12,2) NOT NULL,
  "taxTotal"   DECIMAL(12,2) NOT NULL,
  "grossTotal" DECIMAL(12,2) NOT NULL,

  "status"    "OutgoingInvoiceStatus" NOT NULL DEFAULT 'ISSUED',

  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "outgoing_invoices_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "outgoing_invoice_lines" (
  "id"          TEXT NOT NULL,
  "invoiceId"   TEXT NOT NULL,
  "position"    INTEGER NOT NULL,
  "description" TEXT NOT NULL,
  "quantity"    DECIMAL(12,3) NOT NULL,
  "unitNet"     DECIMAL(12,2) NOT NULL,
  "vatRate"     DECIMAL(5,2) NOT NULL,
  "lineNet"     DECIMAL(12,2) NOT NULL,
  "lineTax"     DECIMAL(12,2) NOT NULL,

  CONSTRAINT "outgoing_invoice_lines_pkey" PRIMARY KEY ("id")
);

-- The invoice receipt fiscalises the DOCUMENT, not an order: nullable, unique
-- (one receipt per invoice), kept when the invoice reference goes away.
ALTER TABLE "FtReceipt"
  ADD COLUMN "invoiceId" TEXT;

CREATE UNIQUE INDEX "outgoing_invoices_branchId_invoiceNumber_key"
  ON "outgoing_invoices"("branchId", "invoiceNumber");
CREATE INDEX "outgoing_invoices_branchId_status_issuedAt_idx"
  ON "outgoing_invoices"("branchId", "status", "issuedAt");
CREATE UNIQUE INDEX "FtReceipt_invoiceId_key" ON "FtReceipt"("invoiceId");

CREATE INDEX "outgoing_invoice_lines_invoiceId_position_idx"
  ON "outgoing_invoice_lines"("invoiceId", "position");

ALTER TABLE "outgoing_invoices"
  ADD CONSTRAINT "outgoing_invoices_branchId_fkey"
  FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "outgoing_invoices"
  ADD CONSTRAINT "outgoing_invoices_customerId_fkey"
  FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "outgoing_invoices"
  ADD CONSTRAINT "outgoing_invoices_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "outgoing_invoice_lines"
  ADD CONSTRAINT "outgoing_invoice_lines_invoiceId_fkey"
  FOREIGN KEY ("invoiceId") REFERENCES "outgoing_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "FtReceipt"
  ADD CONSTRAINT "FtReceipt_invoiceId_fkey"
  FOREIGN KEY ("invoiceId") REFERENCES "outgoing_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
