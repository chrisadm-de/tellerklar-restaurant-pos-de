// cii-writer.spec.ts — structural tests for the XRechnung CII writer.
// Pins the EN 16931 business terms the KoSIT Schematron checks and the
// round-trip invariant with the stage-1 persisted figures.

import {
  buildInvoiceCii,
  ciiDate,
  amt,
  pct,
  CiiExportError,
  type CiiSeller,
} from './cii-writer';
import type { InvoiceDto } from '@tellerklar-restaurant/types';

const seller: CiiSeller = {
  name: 'Restaurant Beispiel GmbH',
  vatId: 'DE123456789',
  countryCode: 'DE',
  line1: 'Speisegasse 5',
  city: 'Berlin',
  zip: '10115',
  email: 'rechnung@restaurant-beispiel.de',
  iban: 'DE02120300000000202051',
};

function sampleInvoice(): InvoiceDto {
  return {
    id: 'inv1',
    invoiceNumber: 'RESTAURANT-2026-0001',
    branchId: 'b1',
    customerId: 'c1',
    customerName: 'Muster Kundin GmbH',
    orderId: null,
    issuedAt: '2026-12-05T09:00:00.000Z',
    dueAt: '2026-12-19T09:00:00.000Z',
    currency: 'EUR',
    buyerReference: 'AB-2026-4711',
    buyer: {
      name: 'Muster Kundin GmbH',
      line1: 'Kundenweg 12',
      city: 'Hamburg',
      zip: '20095',
      countryCode: 'DE',
      vatId: 'DE987654321',
      email: 'ap@muster-kundin.de',
    },
    status: 'ISSUED',
    netTotal: 112,
    taxTotal: 19.84,
    grossTotal: 131.84,
    taxBreakdown: [
      { vatRate: 7, net: 12, tax: 0.84, gross: 12.84 },
      { vatRate: 19, net: 100, tax: 19, gross: 119 },
    ],
    lines: [
      {
        description: 'Catering Buffet 2026-12-04',
        quantity: 1,
        unitNet: 100,
        vatRate: 19,
        lineNet: 100,
        lineTax: 19,
      },
      {
        description: 'Getränkepaket (7%)',
        quantity: 2,
        unitNet: 6,
        vatRate: 7,
        lineNet: 12,
        lineTax: 0.84,
      },
    ],
    fiscal: null,
  };
}

describe('cii-writer', () => {
  it('formats CII dates as DDMMYYYY (format 102)', () => {
    expect(ciiDate('2026-12-05T09:00:00.000Z')).toBe('20261205');
    expect(ciiDate('2026-01-09T00:00:00.000Z')).toBe('20260109');
  });

  it('formats amounts and percentages with exactly two decimals', () => {
    expect(amt(19.84)).toBe('19.84');
    expect(amt(0.1 + 0.2)).toBe('0.30');
    expect(pct(19)).toBe('19.00');
    expect(pct(7)).toBe('7.00');
  });

  it('emits an XRechnung 3.0 guideline id and document type 380', () => {
    const xml = buildInvoiceCii(sampleInvoice(), seller);
    expect(xml).toContain(
      'urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0',
    );
    expect(xml).toContain('<ram:TypeCode>380</ram:TypeCode>');
  });

  it('carries invoice number, issue and due dates, currency', () => {
    const xml = buildInvoiceCii(sampleInvoice(), seller);
    expect(xml).toContain('<ram:ID>RESTAURANT-2026-0001</ram:ID>');
    expect(xml).toContain('20261205'); // issue date
    expect(xml).toContain('20261219'); // due date
    expect(xml).toContain(
      '<ram:InvoiceCurrencyCode>EUR</ram:InvoiceCurrencyCode>',
    );
  });

  it('maps each line with 1-based LineID, name, net price and VAT rate', () => {
    const xml = buildInvoiceCii(sampleInvoice(), seller);
    expect(xml).toContain('<ram:LineID>1</ram:LineID>');
    expect(xml).toContain('<ram:LineID>2</ram:LineID>');
    expect(xml).toContain('<ram:Name>Catering Buffet 2026-12-04</ram:Name>');
    expect(xml).toContain(
      '<ram:RateApplicablePercent>19.00</ram:RateApplicablePercent>',
    );
    expect(xml).toContain(
      '<ram:RateApplicablePercent>7.00</ram:RateApplicablePercent>',
    );
    expect(xml).toContain('<ram:LineTotalAmount>100.00</ram:LineTotalAmount>');
    expect(xml).toContain('<ram:LineTotalAmount>12.00</ram:LineTotalAmount>');
  });

  it('writes one VAT breakdown per rate with the persisted figures (BT-116..BT-122)', () => {
    const xml = buildInvoiceCii(sampleInvoice(), seller);
    expect(xml).toContain('<ram:BasisAmount>100.00</ram:BasisAmount>');
    expect(xml).toContain('<ram:BasisAmount>12.00</ram:BasisAmount>');
    expect(xml).toContain('<ram:CalculatedAmount>19.00</ram:CalculatedAmount>');
    expect(xml).toContain('<ram:CalculatedAmount>0.84</ram:CalculatedAmount>');
  });

  it('writes the document totals (BT-106/BT-109/BT-110/BT-112/BT-115)', () => {
    const xml = buildInvoiceCii(sampleInvoice(), seller);
    expect(xml).toContain('<ram:LineTotalAmount>112.00</ram:LineTotalAmount>');
    expect(xml).toContain(
      '<ram:TaxBasisTotalAmount>112.00</ram:TaxBasisTotalAmount>',
    );
    expect(xml).toContain(
      '<ram:TaxTotalAmount currencyID="EUR">19.84</ram:TaxTotalAmount>',
    );
    expect(xml).toContain(
      '<ram:GrandTotalAmount>131.84</ram:GrandTotalAmount>',
    );
    expect(xml).toContain(
      '<ram:DuePayableAmount>131.84</ram:DuePayableAmount>',
    );
  });

  it('includes seller and buyer, both with VA tax registrations (BT-31/BT-48)', () => {
    const xml = buildInvoiceCii(sampleInvoice(), seller);
    expect(xml).toContain('<ram:Name>Restaurant Beispiel GmbH</ram:Name>');
    expect(xml).toContain('<ram:ID schemeID="VA">DE123456789</ram:ID>');
    // Buyer block
    expect(xml).toContain('<ram:Name>Muster Kundin GmbH</ram:Name>');
    expect(xml).toContain('<ram:ID schemeID="VA">DE987654321</ram:ID>');
    expect(xml).toContain('<ram:LineOne>Kundenweg 12</ram:LineOne>');
    expect(xml).toContain('<ram:CountryID>DE</ram:CountryID>');
  });

  it('carries the buyer reference (BT-10), mandatory in XRechnung (BR-DE-15)', () => {
    const xml = buildInvoiceCii(sampleInvoice(), seller);
    expect(xml).toContain(
      '<ram:BuyerReference>AB-2026-4711</ram:BuyerReference>',
    );
    // Without it the export must refuse, not emit a rejected document.
    expect(() =>
      buildInvoiceCii({ ...sampleInvoice(), buyerReference: null }, seller),
    ).toThrow(CiiExportError);
  });

  it('escapes XML special characters in free-text fields and drops control chars', () => {
    const inv = sampleInvoice();
    inv.lines[0].description = 'Catering <Buffet> & "Menü ①\x07';
    const xml = buildInvoiceCii(inv, seller);
    expect(xml).toContain('&lt;Buffet&gt; &amp;');
    // eslint-disable-next-line no-control-regex
    expect(xml).not.toMatch(/[\x00-\x08]/);
  });

  it('omits the buyer VAT registration when the buyer has none (BT-48 optional)', () => {
    const inv = sampleInvoice();
    inv.buyer.vatId = null;
    const xml = buildInvoiceCii(inv, seller);
    expect(xml.match(/schemeID="VA"/g)).toHaveLength(1); // seller only
  });
});
