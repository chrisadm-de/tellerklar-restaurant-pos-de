/**
 * fiskaltrust-de.constants.ts — KassenSichV case values and rate mappings
 *
 * Every value here comes from fiskaltrust's German reference tables, not from
 * pattern-matching the Greek module. The two markets share the layout
 * CCCC_vlll_gggg_txcc but NOT the same version nibble: the DE table publishes
 * v=0 (`0x4445_0000_...`), the GR table v=2 (`0x4752_2000_...`). Copying the
 * Greek constants across would silently produce invalid receipt cases that the
 * middleware accepts (HTTP 200) without booking the right document type — the
 * exact class of failure that cost days on myDATA. So DE is read literally
 * from https://docs.fiskaltrust.cloud/.../germany/reference-tables/ftreceiptcase
 * and ftchargeitemcase / ftpayitemcase.
 */

// ASCII 'D'=0x44, 'E'=0x45 → bytes 8-7 of every case value for Germany.
export const COUNTRY_DE = 0x4445000000000000n;

// ─── ftReceiptCase (Type of Receipt) ────────────────────────────────────────
// Source: germany/reference-tables/ftreceiptcase
export const RECEIPT_CASE_POS = COUNTRY_DE | 0x0000000000000001n; // Pos-receipt (Beleg / Kassenbeleg)
export const RECEIPT_CASE_ZERO = COUNTRY_DE | 0x0000000000000002n; // Zero-receipt (communication/functional test)
export const RECEIPT_CASE_START = COUNTRY_DE | 0x0000000000000003n; // Initial operation / start-receipt (queue start)
export const RECEIPT_CASE_STOP = COUNTRY_DE | 0x0000000000000004n; // Out-of-operation / stop-receipt (IRREVERSIBLE)
export const RECEIPT_CASE_DAILY_CLOSING = COUNTRY_DE | 0x0000000000000007n; // Daily-closing (Tagesabschluss)
export const RECEIPT_CASE_INVOICE_B2B = COUNTRY_DE | 0x000000000000000cn; // Invoice issued by the supplier (B2B Rechnung, no POS receipt)
export const RECEIPT_CASE_CANCEL = COUNTRY_DE | 0x0000000000000016n; // Cancel/void a receipt

// Global flag (gggg = 0100 at bits 16-19) that reverses an already paid sale as
// a NEW business case (Retoure). KassenSichV never edits a receipt in place.
// The gggg nibble is the FOUR hex digits 16-19, so 0x0100 shifts to bit 24 —
// NOT 0x0001<<16 (that is the item-level IsVoid). Verified against the table.
// Source: general/reference-tables — Receipt flags IsReturn(0100)/IsVoid(0004).
export const RECEIPT_FLAG_IS_RETURN = 0x0100n << 16n; // = 0x0000000001000000

// ─── ftChargeItemCase (Type of Service) ─────────────────────────────────────
// Layout CCCC_vlll_gggg_NNSV. For an ordinary good/service, NN=00 and S=0, so
// the VAT rate code V is the only varying part of the low nibble.
// Source: germany/reference-tables/ftchargeitemcase (1.1.2019 rates)
export const CHARGE_ITEM_BASE = COUNTRY_DE; // V is OR-ed in per line
export const VAT_19 = 0x1n; // normal, 19.00% (Regelsteuersatz)
export const VAT_7 = 0x2n; // discounted-1, 7% (Ermäßigter Steuersatz)
export const VAT_10_7 = 0x3n; // special-1, 10.70% (§24 Abs.1 Nr.3 UStG)
export const VAT_5_5 = 0x4n; // special-2, 5.50% (§24 Abs.1 Nr.1 UStG)
export const VAT_NOT_TAXABLE = 0x5n; // nicht steuerbar
export const VAT_ZERO = 0x6n; // 0%

/**
 * German VAT percentage → fiskaltrust V rate code.
 *
 * The table is the published 1.1.2019 set. A rate outside it (e.g. the
 * temporary 16%/5% COVID rates on historical orders) has no V code; the caller
 * then omits ftChargeItemCase, which the docs allow as a fallback, instead of
 * guessing a code that the middleware would reject after a full round trip.
 */
export const VAT_CODE_BY_RATE = new Map<number, bigint>([
  [19, VAT_19],
  [7, VAT_7],
  [10.7, VAT_10_7],
  [5.5, VAT_5_5],
  [0, VAT_ZERO],
]);

/**
 * Rates that exist in Germany and can be fiscalised.
 *
 * Not the same set as Greece. German restaurant trade: food is usually 7%
 * (reduced), drinks 19% (standard) — but the exact rate is master data the
 * operator sets per item; this set only guards against values that can never
 * be valid (e.g. an Indian 5%/12%/18% GST left over from the upstream seed).
 */
export const GERMAN_VAT_RATES = new Set([0, 5.5, 7, 10.7, 19]);

// ─── ftPayItemCase (Type of Payment) ────────────────────────────────────────
// Layout CCCC_vlll_gggg_xxPP — PP is the payment type byte.
// Source: germany/reference-tables/ftpayitemcase
export const PAY_CASH = COUNTRY_DE | 0x0000000000000001n; // 01 Bar
export const PAY_EC_CARD = COUNTRY_DE | 0x0000000000000004n; // 04 EC-/Debitkarte
export const PAY_CREDIT_CARD = COUNTRY_DE | 0x0000000000000005n; // 05 Kreditkarte
export const PAY_ONLINE = COUNTRY_DE | 0x0000000000000006n; // 06 ElZahlungsdienstleister
export const PAY_CUSTOMER_CARD = COUNTRY_DE | 0x0000000000000007n; // 07 Guthabenkarte
export const PAY_SEPA = COUNTRY_DE | 0x0000000000000008n; // 08 SEPA-Überweisung
export const PAY_OTHER_BANK = COUNTRY_DE | 0x0000000000000009n; // 09 Other bank transfer
export const PAY_CHANGE = COUNTRY_DE | 0x000000000000000bn; // 0B Wechselgeld
// Tip to employee is its own pay CASE (not a flag on a payment method): the
// DSFinV-K transform requires a NEGATIVE amount and maps it to TrinkgeldAN.
// Source: germany/reference-tables/ftpayitemcase — 0x…0010 "Tip to employee".
export const PAY_TIP = COUNTRY_DE | 0x0000000000000010n;

/**
 * PaymentMethod (our enum) → ftPayItemCase (DE).
 *
 * CARD maps to EC-/Debitkarte (04), not Kreditkarte (05): girocard is the
 * dominant card in German retail, and DSFinV-K distinguishes them. A restaurant
 * that needs separate credit-card reporting should split the payment method
 * upstream — the module cannot tell the two apart from a single CARD tender.
 */
export const PAY_CASE_BY_METHOD = new Map<string, bigint>([
  ['CASH', PAY_CASH],
  ['CARD', PAY_EC_CARD],
  ['UPI', PAY_ONLINE],
  ['WALLET', PAY_ONLINE],
  ['BANK_TRANSFER', PAY_SEPA],
  ['GIFT_CARD', PAY_CUSTOMER_CARD],
  ['STORE_CREDIT', PAY_CUSTOMER_CARD],
  ['OTHER', PAY_OTHER_BANK],
]);

// Charge/pay item flag marking a line as returned: quantity and amount are
// inverted relative to the original. Only the units actually handed back carry
// it, which is what separates a partial refund from a full one.
// Source: general/reference-tables — ChargeItem/PayItem flags (gggg = 0002).
export const ITEM_RETURN_FLAG = 0x0000000000020000n;

/**
 * PaymentMethod (our enum) → German label for the pay item Description.
 *
 * The Description is what the printed Beleg and the DSFinV-K export show as
 * "Zahlungsart", so it must be German. The enum values themselves are stable
 * API identifiers (CASH/CARD) and must not leak into the fiscal payload.
 */
export const PAY_LABEL_DE_BY_METHOD = new Map<string, string>([
  ['CASH', 'BAR'],
  ['CARD', 'KARTE'],
  ['UPI', 'UPI'],
  ['WALLET', 'WALLET'],
  ['BANK_TRANSFER', 'UEBERWEISUNG'],
  ['GIFT_CARD', 'GESCHENKKARTE'],
  ['STORE_CREDIT', 'GUTHABEN'],
  ['OTHER', 'SONSTIGES'],
]);

/** ftChargeItemCase for a German VAT percentage, or undefined when unmapped. */
export function chargeItemCase(vatRate: number): bigint | undefined {
  const code = VAT_CODE_BY_RATE.get(vatRate);
  return code === undefined ? undefined : CHARGE_ITEM_BASE | code;
}

/** ftPayItemCase for one of our PaymentMethod values. */
export function payItemCase(method: string): bigint {
  return PAY_CASE_BY_METHOD.get(method) ?? PAY_OTHER_BANK;
}

/**
 * ftPayItemCase for a payment, honouring the card funding the gateway
 * reported: CARD + 'credit' books 05 (Kreditkarte), everything else stays on
 * 04 (EC-/Debitkarte) — girocard is the dominant card in German retail, so a
 * CARD tender without funding data must default to EC/Debit, never to credit.
 */
export function payItemCaseFor(
  method: string,
  cardFunding?: string | null,
): bigint {
  if (method === 'CARD' && cardFunding === 'credit') return PAY_CREDIT_CARD;
  return payItemCase(method);
}

/**
 * German Description for a PaymentMethod, falling back to the raw value for
 * methods added upstream that have no label yet (never an empty Description).
 */
export function payMethodLabel(method: string): string {
  return PAY_LABEL_DE_BY_METHOD.get(method) ?? method;
}

/**
 * Label for a payment, distinguishing the card funding on the Description:
 * KARTE (EC/Debit) vs KREDITKARTE. Non-card methods keep the plain label.
 */
export function payMethodLabelFor(
  method: string,
  cardFunding?: string | null,
): string {
  if (method === 'CARD' && cardFunding === 'credit') return 'KREDITKARTE';
  return payMethodLabel(method);
}

/**
 * ftPayItemCaseData.cbPayItemLines for a card payment: the terminal slip
 * block fiskaltrust prints below the payments (docs "Additional Lines on the
 * Receipt" → Payment receipts). The PAN is masked to the last four digits;
 * never send the full number to the queue.
 */
export function cardPayItemLines(lines: string[] | null): string[] | undefined {
  return lines && lines.length > 0 ? lines : undefined;
}
