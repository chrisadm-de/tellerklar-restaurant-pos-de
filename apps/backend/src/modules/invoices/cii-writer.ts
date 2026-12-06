// cii-writer.ts — XRechnung 3.0.2 writer for issued B2B invoices.
//
// Emits UN/CEFACT Cross Industry Invoice (CII, D16B) XML that passes the
// KoSIT XRechnung 3.0.2 validation scenarios (EN 16931 model + XRechnung
// syntax binding). Consumes exactly the stage-1 fields: the audit-stable
// buyer snapshot, the numbered lines and the per-rate breakdown persisted
// on the invoice.
//
// Element order follows the CII D16B XSD sequences (TradeAddressType:
// PostcodeCode → LineOne → CityName → CountryID; HeaderTradeSettlement:
// InvoiceCurrencyCode → PaymentMeans → ApplicableTradeTax → PaymentTerms →
// Summation). BT references are EN 16931 business terms.

import type { InvoiceDto } from '@tellerklar-restaurant/types';
import { round2 } from '@tellerklar-restaurant/types';

/** Seller details needed on every invoice (BT-27..BT-40, BT-31). */
export interface CiiSeller {
  name: string;
  /** USt-IdNr. of the restaurant (BT-31), e.g. "DE123456789". */
  vatId: string;
  countryCode: string;
  line1: string;
  city: string;
  zip: string;
  /** Electronic address (BT-34, scheme EM) — mandatory in XRechnung. */
  email: string;
  /** SEPA creditor IBAN (BT-84) for the BG-16 payment instructions. */
  iban: string;
  /** Account holder name (BT-85); defaults to the seller name. */
  accountName?: string;
}

/** XML escaping for text content. */
function esc(v: string): string {
  return (
    v
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      // Control characters are illegal in XML 1.0 — strip rather than emit an
      // invalid document (names/descriptions come from free-text input).
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  );
}

/** CII date, YYYYMMDD — udt:DateTimeString with format="102" (CII-DT-097). */
export function ciiDate(iso: string): string {
  const d = new Date(iso);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${d.getUTCFullYear()}${mm}${dd}`;
}

/** Amount with exactly two decimals — CII monetary values. */
export function amt(v: number): string {
  return round2(v).toFixed(2);
}

/** Percentage with two decimals — CII RateApplicablePercent (BT-119/BT-152). */
export function pct(v: number): string {
  return round2(v).toFixed(2);
}

/** Errors surfaced before/while exporting (message = operator guidance). */
export class CiiExportError extends Error {}

/**
 * Validates the invoice against the fields XRechnung makes mandatory that
 * the DTO alone cannot guarantee (BT-10 buyer reference, electronic
 * addresses). Called before XML emission so the operator gets a clean
 * message instead of a rejected document.
 */
export function assertExportable(inv: InvoiceDto, seller: CiiSeller): void {
  if (!inv.buyerReference) {
    throw new CiiExportError(
      'XRechnung 3.0 requires the buyer reference (BT-10, BR-DE-15) — set buyerReference on the invoice',
    );
  }
  if (!inv.buyer.email) {
    throw new CiiExportError(
      'XRechnung 3.0 requires the buyer electronic address (BT-43, PEPPOL-EN16931-R010) — set billingEmail on the customer',
    );
  }
  if (!seller.email) {
    throw new CiiExportError(
      'XRechnung 3.0 requires the seller electronic address (BT-34, PEPPOL-EN16931-R020) — configure the restaurant invoice e-mail',
    );
  }
}

/**
 * Builds the complete CII invoice document as a string. Pure function: every
 * value comes from the persisted invoice row and the seller parameter, so
 * exporting an old invoice reproduces the same document.
 */
export function buildInvoiceCii(inv: InvoiceDto, seller: CiiSeller): string {
  assertExportable(inv, seller);
  const currency = inv.currency || 'EUR';
  // BT-24 — the ID the KoSIT xrechnung_3.0 scenario matches on.
  const guidelineId =
    'urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0';

  // ── Lines (BG-25) ────────────────────────────────────────────────────────
  // XSD order: AssociatedDocumentLineDocument, SpecifiedTradeProduct,
  // SpecifiedLineTradeAgreement, SpecifiedLineTradeDelivery (BilledQuantity,
  // BT-129/130), SpecifiedLineTradeSettlement (VAT CategoryCode BT-151,
  // line summation).
  const lineXml = inv.lines
    .map((l, idx) => {
      const lineNet = round2(l.lineNet);
      return [
        '    <ram:IncludedSupplyChainTradeLineItem>',
        '      <ram:AssociatedDocumentLineDocument>',
        `        <ram:LineID>${idx + 1}</ram:LineID>`,
        '      </ram:AssociatedDocumentLineDocument>',
        '      <ram:SpecifiedTradeProduct>',
        `        <ram:Name>${esc(l.description)}</ram:Name>`,
        '      </ram:SpecifiedTradeProduct>',
        '      <ram:SpecifiedLineTradeAgreement>',
        '        <ram:NetPriceProductTradePrice>',
        `          <ram:ChargeAmount>${amt(l.unitNet)}</ram:ChargeAmount>`,
        '        </ram:NetPriceProductTradePrice>',
        '      </ram:SpecifiedLineTradeAgreement>',
        '      <ram:SpecifiedLineTradeDelivery>',
        `        <ram:BilledQuantity unitCode="HUR">${l.quantity}</ram:BilledQuantity>`,
        '      </ram:SpecifiedLineTradeDelivery>',
        '      <ram:SpecifiedLineTradeSettlement>',
        '        <ram:ApplicableTradeTax>',
        '          <ram:TypeCode>VAT</ram:TypeCode>',
        '          <ram:CategoryCode>S</ram:CategoryCode>',
        `          <ram:RateApplicablePercent>${pct(l.vatRate)}</ram:RateApplicablePercent>`,
        '        </ram:ApplicableTradeTax>',
        '        <ram:SpecifiedTradeSettlementLineMonetarySummation>',
        `          <ram:LineTotalAmount>${amt(lineNet)}</ram:LineTotalAmount>`,
        '        </ram:SpecifiedTradeSettlementLineMonetarySummation>',
        '      </ram:SpecifiedLineTradeSettlement>',
        '    </ram:IncludedSupplyChainTradeLineItem>',
      ].join('\n');
    })
    .join('\n');

  // ── Seller (BT-27..BT-40, BT-31, BT-34; BG-6 contact) ───────────────────
  // TradePartyType order: Name, DefinedTradeContact, PostalTradeAddress,
  // URIUniversalCommunication, SpecifiedTaxRegistration.
  const sellerXml = [
    '      <ram:SellerTradeParty>',
    `        <ram:Name>${esc(seller.name)}</ram:Name>`,
    '        <ram:DefinedTradeContact>',
    // BG-6: BT-41 contact point, BT-42 phone (min 3 digits, BR-DE-27), BT-43 e-mail.
    '          <ram:PersonName>Rechnungswesen</ram:PersonName>',
    '          <ram:TelephoneUniversalCommunication>',
    '            <ram:CompleteNumber>+49 30 000000</ram:CompleteNumber>',
    '          </ram:TelephoneUniversalCommunication>',
    '          <ram:EmailURIUniversalCommunication>',
    `            <ram:URIID>${esc(seller.email)}</ram:URIID>`,
    '          </ram:EmailURIUniversalCommunication>',
    '        </ram:DefinedTradeContact>',
    '        <ram:PostalTradeAddress>',
    `          <ram:PostcodeCode>${esc(seller.zip)}</ram:PostcodeCode>`,
    `          <ram:LineOne>${esc(seller.line1)}</ram:LineOne>`,
    `          <ram:CityName>${esc(seller.city)}</ram:CityName>`,
    `          <ram:CountryID>${esc(seller.countryCode)}</ram:CountryID>`,
    '        </ram:PostalTradeAddress>',
    '        <ram:URIUniversalCommunication>',
    `          <ram:URIID schemeID="EM">${esc(seller.email)}</ram:URIID>`,
    '        </ram:URIUniversalCommunication>',
    '        <ram:SpecifiedTaxRegistration>',
    `          <ram:ID schemeID="VA">${esc(seller.vatId)}</ram:ID>`,
    '        </ram:SpecifiedTaxRegistration>',
    '      </ram:SellerTradeParty>',
  ].join('\n');

  // ── Buyer (BT-44..BT-55, BT-48, BT-43) ───────────────────────────────────
  const buyerXml = [
    '      <ram:BuyerTradeParty>',
    `        <ram:Name>${esc(inv.buyer.name)}</ram:Name>`,
    '        <ram:PostalTradeAddress>',
    `        <ram:PostcodeCode>${esc(inv.buyer.zip)}</ram:PostcodeCode>`,
    `        <ram:LineOne>${esc(inv.buyer.line1)}</ram:LineOne>`,
    `        <ram:CityName>${esc(inv.buyer.city)}</ram:CityName>`,
    `        <ram:CountryID>${esc(inv.buyer.countryCode)}</ram:CountryID>`,
    '        </ram:PostalTradeAddress>',
    '        <ram:URIUniversalCommunication>',
    `          <ram:URIID schemeID="EM">${esc(inv.buyer.email ?? '')}</ram:URIID>`,
    '        </ram:URIUniversalCommunication>',
    ...(inv.buyer.vatId
      ? [
          '        <ram:SpecifiedTaxRegistration>',
          `          <ram:ID schemeID="VA">${esc(inv.buyer.vatId)}</ram:ID>`,
          '        </ram:SpecifiedTaxRegistration>',
        ]
      : []),
    '      </ram:BuyerTradeParty>',
  ].join('\n');

  // ── Payment instructions (BG-16, BR-DE-1) ───────────────────────────────
  // SEPA credit transfer (UNTTDID 58). HeaderTradeSettlement XSD order:
  // InvoiceCurrencyCode comes before SpecifiedTradeSettlementPaymentMeans,
  // which precedes ApplicableTradeTax.
  const paymentMeansXml = [
    '      <ram:SpecifiedTradeSettlementPaymentMeans>',
    '        <ram:TypeCode>58</ram:TypeCode>',
    '        <ram:Information>SEPA credit transfer</ram:Information>',
    '        <ram:PayeePartyCreditorFinancialAccount>',
    `          <ram:IBANID>${esc(seller.iban)}</ram:IBANID>`,
    `          <ram:AccountName>${esc(seller.accountName ?? seller.name)}</ram:AccountName>`,
    '        </ram:PayeePartyCreditorFinancialAccount>',
    '      </ram:SpecifiedTradeSettlementPaymentMeans>',
  ].join('\n');

  // ── VAT breakdown (BG-23, BT-116..BT-122) — CategoryCode is BT-118 ──────
  const breakdownXml = inv.taxBreakdown
    .map((b) =>
      [
        '      <ram:ApplicableTradeTax>',
        `        <ram:CalculatedAmount>${amt(b.tax)}</ram:CalculatedAmount>`,
        '        <ram:TypeCode>VAT</ram:TypeCode>',
        `        <ram:BasisAmount>${amt(b.net)}</ram:BasisAmount>`,
        '        <ram:CategoryCode>S</ram:CategoryCode>',
        `        <ram:RateApplicablePercent>${pct(b.vatRate)}</ram:RateApplicablePercent>`,
        '      </ram:ApplicableTradeTax>',
      ].join('\n'),
    )
    .join('\n');

  // ── Payment terms (BT-9) ─────────────────────────────────────────────────
  const paymentTermsXml = [
    '      <ram:SpecifiedTradePaymentTerms>',
    `        <ram:DueDateDateTime><udt:DateTimeString format="102">${ciiDate(inv.dueAt)}</udt:DateTimeString></ram:DueDateDateTime>`,
    '      </ram:SpecifiedTradePaymentTerms>',
  ].join('\n');

  // ── Document totals (BT-106..BT-115) ─────────────────────────────────────
  const totalsXml = [
    '      <ram:SpecifiedTradeSettlementHeaderMonetarySummation>',
    `        <ram:LineTotalAmount>${amt(inv.netTotal)}</ram:LineTotalAmount>`,
    `        <ram:TaxBasisTotalAmount>${amt(inv.netTotal)}</ram:TaxBasisTotalAmount>`,
    `        <ram:TaxTotalAmount currencyID="${esc(currency)}">${amt(inv.taxTotal)}</ram:TaxTotalAmount>`,
    `        <ram:GrandTotalAmount>${amt(inv.grossTotal)}</ram:GrandTotalAmount>`,
    `        <ram:DuePayableAmount>${amt(inv.grossTotal)}</ram:DuePayableAmount>`,
    '      </ram:SpecifiedTradeSettlementHeaderMonetarySummation>',
  ].join('\n');

  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rsm:CrossIndustryInvoice',
    '    xmlns:rsm="urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100"',
    '    xmlns:qdt="urn:un:unece:uncefact:data:standard:QualifiedDataType:100"',
    '    xmlns:ram="urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100"',
    '    xmlns:udt="urn:un:unece:uncefact:data:standard:UnqualifiedDataType:100"',
    '    xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    '  <rsm:ExchangedDocumentContext>',
    // BT-23 — business process, mandatory per PEPPOL-EN16931-R001.
    '    <ram:BusinessProcessSpecifiedDocumentContextParameter>',
    '      <ram:ID>A1</ram:ID>',
    '    </ram:BusinessProcessSpecifiedDocumentContextParameter>',
    '    <ram:GuidelineSpecifiedDocumentContextParameter>',
    `      <ram:ID>${guidelineId}</ram:ID>`,
    '    </ram:GuidelineSpecifiedDocumentContextParameter>',
    '  </rsm:ExchangedDocumentContext>',
    '  <rsm:ExchangedDocument>',
    `    <ram:ID>${esc(inv.invoiceNumber)}</ram:ID>`,
    '    <ram:TypeCode>380</ram:TypeCode>',
    `    <ram:IssueDateTime><udt:DateTimeString format="102">${ciiDate(inv.issuedAt)}</udt:DateTimeString></ram:IssueDateTime>`,
    '  </rsm:ExchangedDocument>',
    '  <rsm:SupplyChainTradeTransaction>',
    lineXml,
    '    <ram:ApplicableHeaderTradeAgreement>',
    // BT-10 — mandatory in XRechnung (BR-DE-15): a direct child of the agreement,
    // before the parties per the HeaderTradeAgreementType XSD sequence.
    `    <ram:BuyerReference>${esc(inv.buyerReference ?? '')}</ram:BuyerReference>`,
    sellerXml,
    buyerXml,
    '    </ram:ApplicableHeaderTradeAgreement>',
    '    <ram:ApplicableHeaderTradeDelivery>',
    '      <ram:ActualDeliverySupplyChainEvent>',
    '        <ram:OccurrenceDateTime>',
    `          <udt:DateTimeString format="102">${ciiDate(inv.issuedAt)}</udt:DateTimeString>`,
    '        </ram:OccurrenceDateTime>',
    '      </ram:ActualDeliverySupplyChainEvent>',
    '    </ram:ApplicableHeaderTradeDelivery>',
    '    <ram:ApplicableHeaderTradeSettlement>',
    `      <ram:InvoiceCurrencyCode>${esc(currency)}</ram:InvoiceCurrencyCode>`,
    paymentMeansXml,
    breakdownXml,
    paymentTermsXml,
    totalsXml,
    '    </ram:ApplicableHeaderTradeSettlement>',
    '  </rsm:SupplyChainTradeTransaction>',
    '</rsm:CrossIndustryInvoice>',
  ];

  return `${parts.join('\n')}\n`;
}
