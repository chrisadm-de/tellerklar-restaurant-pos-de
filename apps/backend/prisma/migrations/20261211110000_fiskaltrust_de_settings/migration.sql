-- Germany KassenSichV: fiskaltrust.Middleware connection per branch.
-- Additive and optional: a branch without a row keeps using the environment
-- variables (FISKALTRUST_DE_*), so BYODC installs and existing deployments are
-- unaffected. The access token is stored sealed (AES-256-GCM); the ciphertext
-- column is nullable so a BYODC-only branch can store just URL + CashBox id.
CREATE TYPE "FiskaltrustDeMode" AS ENUM ('BYODC', 'CLOUD');

CREATE TABLE "fiskaltrust_de_settings" (
  "id" TEXT NOT NULL,
  "branchId" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "mode" "FiskaltrustDeMode" NOT NULL DEFAULT 'CLOUD',
  "url" TEXT NOT NULL DEFAULT 'https://pos-api-sandbox.fiskaltrust.cloud',
  "cashboxId" TEXT,
  "accessTokenEncrypted" TEXT,
  "sandbox" BOOLEAN NOT NULL DEFAULT true,
  "posSystemId" TEXT,
  "terminalId" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "fiskaltrust_de_settings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "fiskaltrust_de_settings_branchId_key" ON "fiskaltrust_de_settings"("branchId");

ALTER TABLE "fiskaltrust_de_settings" ADD CONSTRAINT "fiskaltrust_de_settings_branchId_fkey"
  FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
