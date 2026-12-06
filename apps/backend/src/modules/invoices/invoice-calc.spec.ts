// invoice-calc.spec.ts — money invariants of the B2B invoice helpers.
// Pure-function spec, no database. The same round2/invoiceLineTotals/
// invoiceTaxBreakdown/invoiceTotals run server-side on every issue, so these
// assertions pin exactly what gets persisted and what the CII writer (stage 2)
// consumes.

import {
  invoiceLineTotals,
  invoiceTaxBreakdown,
  invoiceTotals,
  isValidDeVatId,
  round2,
} from '@tellerklar-restaurant/types';

describe('invoice money calculations', () => {
  it('rounds correctly away from float drift', () => {
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(round2(10.005)).toBe(10.01);
  });

  it('computes line net and tax from unit price, quantity and VAT rate', () => {
    expect(
      invoiceLineTotals({ quantity: 10, unitNet: 9.5, vatRate: 19 }),
    ).toEqual({
      lineNet: 95,
      lineTax: 18.05,
    });
    expect(
      invoiceLineTotals({ quantity: 3, unitNet: 4.0, vatRate: 7 }),
    ).toEqual({
      lineNet: 12,
      lineTax: 0.84,
    });
    // A zero-rated line carries no tax.
    expect(invoiceLineTotals({ quantity: 2, unitNet: 5, vatRate: 0 })).toEqual({
      lineNet: 10,
      lineTax: 0,
    });
  });

  it('aggregates totals per VAT rate and keeps them exact', () => {
    const breakdown = invoiceTaxBreakdown([
      { vatRate: 19, lineNet: 95, lineTax: 18.05 },
      { vatRate: 7, lineNet: 12, lineTax: 0.84 },
      { vatRate: 19, lineNet: 5, lineTax: 0.95 },
    ]);
    expect(breakdown).toEqual([
      { vatRate: 7, net: 12, tax: 0.84, gross: 12.84 },
      { vatRate: 19, net: 100, tax: 19, gross: 119 },
    ]);
    expect(invoiceTotals(breakdown)).toEqual({
      netTotal: 112,
      taxTotal: 19.84,
      grossTotal: 131.84,
    });
  });

  it('keeps the Σ line === Σ breakdown === totals invariant (the CII BT-106..BT-112 rule)', () => {
    const lines = [
      { quantity: 4, unitNet: 3.33, vatRate: 19 },
      { quantity: 7, unitNet: 1.07, vatRate: 7 },
      { quantity: 1, unitNet: 99.99, vatRate: 19 },
    ].map((l) => ({ ...l, ...invoiceLineTotals(l) }));
    const breakdown = invoiceTaxBreakdown(lines);
    const totals = invoiceTotals(breakdown);
    const lineNetSum = round2(lines.reduce((s, l) => s + l.lineNet, 0));
    const lineTaxSum = round2(lines.reduce((s, l) => s + l.lineTax, 0));
    expect(lineNetSum).toBe(totals.netTotal);
    expect(lineTaxSum).toBe(totals.taxTotal);
    expect(round2(totals.netTotal + totals.taxTotal)).toBe(totals.grossTotal);
    for (const b of breakdown) {
      expect(round2(b.net + b.tax)).toBe(b.gross);
    }
  });

  it('validates the German USt-IdNr. shape used before issuing', () => {
    expect(isValidDeVatId('DE123456789')).toBe(true);
    expect(isValidDeVatId(' de123456789 ')).toBe(true);
    expect(isValidDeVatId('ATU12345678')).toBe(false);
    expect(isValidDeVatId('DE12345678')).toBe(false);
    expect(isValidDeVatId('')).toBe(false);
  });
});
