-- Card funding the gateway reported for a card charge ('debit' | 'credit' ...).
-- Picks EC-/Debitkarte (0x…04) vs Kreditkarte (0x…05) on the German fiscal
-- receipt; nullable because cash, wallets and pre-existing rows have none.
ALTER TABLE "gateway_payments" ADD COLUMN "cardFunding" TEXT;
ALTER TABLE "payments" ADD COLUMN "cardFunding" TEXT;
