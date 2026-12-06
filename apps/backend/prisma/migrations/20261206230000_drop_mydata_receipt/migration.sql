-- Remove the Greek myDATA fiscal module. The DE fork runs German fiscalisation
-- through fiskaltrust-de (KassenSichV); myDATA was dead code behind an env flag
-- that no deploy file ever set.
--
-- The table and both enums are dropped. Every statement is IF EXISTS: a database
-- built from the current migration chain never created them, so this migration
-- is a no-op there and only cleans up a database that still carries the table.
--
-- If a database has the old myDATA migrations recorded in _prisma_migrations but
-- the local folders are gone (they were removed with the module), Prisma only
-- reports that at "migrate dev"/"migrate status", not at "migrate deploy".

DROP TABLE IF EXISTS "MyDataReceipt";

DROP TYPE IF EXISTS "MyDataDocumentType";
DROP TYPE IF EXISTS "MyDataReceiptStatus";
