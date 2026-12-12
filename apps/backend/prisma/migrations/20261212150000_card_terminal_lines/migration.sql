-- Rendered terminal-slip lines (card network, masked PAN, authorisation code,
-- reading terminal, charging moment) captured from the gateway for card
-- payments; handed to the fiscal payload as ftPayItemCaseData.cbPayItemLines
-- and printed on the bill. Nullable: cash, wallets and existing rows have none.
ALTER TABLE "gateway_payments" ADD COLUMN "cardTerminalLines" TEXT;
ALTER TABLE "payments" ADD COLUMN "cardTerminalLines" TEXT;
