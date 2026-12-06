-- Tagesabschluss idempotency, enforced by the database.
--
-- recordDailyClosing guarded duplicate closing receipts with a non-atomic
-- findFirst: two concurrent closeDay calls could both find no row and create
-- TWO Tagesabschluss receipts for the same branch/day — two TSE signatures for
-- one business case (KassenSichV violation). A unique index on
-- (orderNumber, documentType='DAILY_CLOSING') makes the second create fail
-- with P2002, which the service now catches and treats as already-closed.
--
-- Partial index: REFUND receipts intentionally reuse the sale's
-- REFUND-<orderNumber> reference across multiple partial refunds, so a plain
-- unique constraint on the column pair would break them.
CREATE UNIQUE INDEX "ft_receipt_daily_closing_reference_key"
    ON "ft_receipts"("orderNumber")
    WHERE "documentType" = 'DAILY_CLOSING';
