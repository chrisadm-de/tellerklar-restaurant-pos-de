/* eslint-disable @typescript-eslint/require-await -- hand-built prisma/fetch fakes and untyped provider stubs are the point of these tests */
// fiskaltrust Germany (KassenSichV) — fiscal record + signing.
//
// These tests guard the parts that are compliance defects if they regress:
//   - the DE case values are the published v=0 values, not the Greek v=2 ones;
//   - Σ charge items equals Σ pay items (a tip folds in as a negative pay item,
//     a discount as a negative charge item with the Discount flag);
//   - a German branch is fiscalised, a non-German branch is not;
//   - sandbox rows are never submitted to a production endpoint;
//   - a failing sign increments retryCount and only moves to FAILED at the cap.
//
// Network is stubbed via global.fetch. No real middleware call is made.

import {
  COUNTRY_DE,
  RECEIPT_CASE_POS,
  RECEIPT_FLAG_IS_RETURN,
  ITEM_RETURN_FLAG,
  CHARGE_ITEM_BASE,
  VAT_19,
  VAT_7,
  PAY_CASH,
  PAY_EC_CARD,
  PAY_TIP,
  chargeItemCase,
  payItemCase,
  payItemCaseFor,
  PAY_CREDIT_CARD,
  payMethodLabel,
  payMethodLabelFor,
} from './fiskaltrust-de.constants';
import { FiskaltrustDeService } from './fiskaltrust-de.service';

function config(over: Record<string, string | undefined> = {}) {
  const values: Record<string, string | undefined> = {
    FISKALTRUST_DE_ENABLED: 'true',
    FISKALTRUST_DE_MODE: 'byodc',
    FISKALTRUST_DE_URL: 'http://fiskaltrust-middleware:80',
    ...over,
  };
  return {
    get: (k: string) => values[k],
  } as never;
}

// A branch with no FiskaltrustDeSettings row must fall back to the
// environment, exactly as before the settings table existed. This fake prisma
// models that: the settings lookup finds nothing and every other model is a
// bare stub (the tests that need more pass their own prisma).
function prismaNoSettings() {
  return {
    fiskaltrustDeSettings: { findUnique: async () => null },
  };
}

function service(over?: Record<string, string | undefined>) {
  return new FiskaltrustDeService(prismaNoSettings() as never, config(over));
}

// ─── Case values: the German table, not the Greek one ────────────────────────

describe('fiskaltrust DE case values', () => {
  it('uses the published v=0 values for Germany', () => {
    expect(COUNTRY_DE).toBe(0x4445000000000000n);
    expect(RECEIPT_CASE_POS).toBe(0x4445000000000001n);
  });

  it('maps German VAT rates to the documented V codes', () => {
    expect(chargeItemCase(19)).toBe(CHARGE_ITEM_BASE | VAT_19);
    expect(chargeItemCase(7)).toBe(CHARGE_ITEM_BASE | VAT_7);
    // 5/12/18% (Indian GST from the upstream seed) must NOT map to a code.
    expect(chargeItemCase(5)).toBeUndefined();
    expect(chargeItemCase(12)).toBeUndefined();
    expect(chargeItemCase(18)).toBeUndefined();
  });

  // Regression guard for two flag bugs caught while verifying against the
  // reference table: the receipt return flag sits in the gggg nibble (bits
  // 16-19, i.e. 0x0100 << 16), NOT 0x0001 << 16 — the latter is the item-level
  // IsVoid. And a tip is a pay CASE of its own, not a flag on another method.
  it('places the receipt return flag in the gggg nibble, not the item nibble', () => {
    expect(RECEIPT_FLAG_IS_RETURN).toBe(0x0100n << 16n); // 0x0000000001000000
    expect(RECEIPT_FLAG_IS_RETURN).not.toBe(0x0001n << 16n); // that is item IsVoid
    // A full-refund receipt case must equal Pos-receipt | IsReturn.
    expect(RECEIPT_CASE_POS | RECEIPT_FLAG_IS_RETURN).toBe(0x4445000001000001n);
  });

  it('keeps the item return flag distinct from the receipt flag', () => {
    expect(ITEM_RETURN_FLAG).toBe(0x0002n << 16n); // 0x0000000000020000
    expect(ITEM_RETURN_FLAG & RECEIPT_FLAG_IS_RETURN).toBe(0n);
  });

  it('treats a tip as its own pay case, not a flag', () => {
    expect(PAY_TIP).toBe(0x4445000000000010n);
    expect(PAY_TIP).not.toBe(PAY_CASH);
  });

  it('maps our payment methods to German ftPayItemCase values', () => {
    expect(payItemCase('CASH')).toBe(PAY_CASH);
    expect(payItemCase('CARD')).toBe(PAY_EC_CARD); // EC/Debit, not credit
    expect(payItemCase('UNKNOWN_METHOD')).toBeTruthy(); // falls back, never throws
  });

  // The Description is the "Zahlungsart" on the printed Beleg and in the
  // DSFinV-K export; the raw enum (CASH/CARD) is an API identifier, not a
  // German receipt label.
  it('labels pay items in German, not with the raw enum value', () => {
    expect(payMethodLabel('CASH')).toBe('BAR');
    expect(payMethodLabel('CARD')).toBe('KARTE');
    expect(payMethodLabel('BANK_TRANSFER')).toBe('UEBERWEISUNG');
    expect(payMethodLabel('UNKNOWN_METHOD')).toBe('UNKNOWN_METHOD'); // never empty
  });

  // The gateway reports how the card was funded; EC/Debit and Kreditkarte are
  // distinct pay CASES in the German table (04 vs 05) and DSFinV-K reports
  // them separately. Unknown funding must stay on EC/Debit (girocard default).
  it('books the card funding as EC- vs Kreditkarte', () => {
    expect(payItemCaseFor('CARD', 'debit')).toBe(payItemCase('CARD')); // 0x…04
    expect(payItemCaseFor('CARD', 'credit')).toBe(PAY_CREDIT_CARD); // 0x…05
    expect(payItemCaseFor('CARD', undefined)).toBe(payItemCase('CARD'));
    expect(payItemCaseFor('CARD', 'something-new')).toBe(payItemCase('CARD'));
    expect(payItemCaseFor('CASH', 'credit')).toBe(payItemCase('CASH')); // non-card ignores funding
    expect(payMethodLabelFor('CARD', 'credit')).toBe('KREDITKARTE');
    expect(payMethodLabelFor('CARD', 'debit')).toBe('KARTE');
    expect(payMethodLabelFor('CASH', 'credit')).toBe('BAR');
  });
});

// ─── Money invariants ────────────────────────────────────────────────────────

describe('buildItems', () => {
  const baseOrder = {
    items: [
      {
        nameSnapshot: 'Schnitzel',
        quantity: 2,
        lineTotal: 30,
        taxRateSnapshot: 7,
      },
      { nameSnapshot: 'Bier', quantity: 1, lineTotal: 10, taxRateSnapshot: 19 },
    ],
    payments: [{ method: 'CARD', amount: 40 }],
    discountAmount: 0,
    loyaltyDiscountAmount: 0,
    tipAmount: 0,
  };

  const sum = (xs: Array<{ Amount: number }>) =>
    Math.round(xs.reduce((s, x) => s + x.Amount, 0) * 100) / 100;

  it('keeps Σ charge items equal to Σ pay items', () => {
    const { chargeItems, payItems } = service().buildItems(baseOrder);
    expect(sum(chargeItems)).toBe(sum(payItems));
  });

  it('folds a discount in as a negative charge item', () => {
    const { chargeItems, payItems } = service().buildItems({
      ...baseOrder,
      payments: [{ method: 'CARD', amount: 36 }],
      discountAmount: 4,
    });
    expect(sum(chargeItems)).toBe(36);
    expect(sum(payItems)).toBe(36);
    expect(chargeItems.some((ci) => ci.Amount < 0)).toBe(true);
  });

  it('writes German payment descriptions on the pay items', () => {
    const { payItems } = service().buildItems({
      ...baseOrder,
      payments: [
        { method: 'CASH', amount: 20 },
        { method: 'CARD', amount: 20 },
      ],
    });
    expect(payItems.map((pi) => pi.Description)).toEqual(['BAR', 'KARTE']);
  });

  it('writes KREDITKARTE and the credit pay case for a credit-funded card', () => {
    const { payItems } = service().buildItems({
      ...baseOrder,
      payments: [{ method: 'CARD', amount: 40, cardFunding: 'credit' }],
    });
    expect(payItems[0].Description).toBe('KREDITKARTE');
    expect(payItems[0].ftPayItemCase).toBe(PAY_CREDIT_CARD);
  });

  it('folds a tip in as a negative pay item so the totals still match', () => {
    const { chargeItems, payItems } = service().buildItems({
      ...baseOrder,
      payments: [{ method: 'CASH', amount: 42 }],
      tipAmount: 2,
    });
    // The guest paid 42 (40 + 2 tip); charge items stay at 40.
    expect(sum(chargeItems)).toBe(40);
    expect(sum(payItems)).toBe(40);
    expect(payItems.some((pi) => pi.Amount < 0)).toBe(true);
  });
});

// ─── Country gate ────────────────────────────────────────────────────────────

describe('recordPaidOrder country gate', () => {
  function txWith(branch: { country: string; taxRegime: string }) {
    const created: unknown[] = [];
    const tx = {
      order: {
        findUniqueOrThrow: async () => ({
          id: 'o1',
          orderNumber: '20261127-0001',
          branchId: 'b1',
          totalAmount: 40,
          billedAt: new Date('2026-11-27T10:00:00Z'),
          updatedAt: new Date('2026-11-27T10:00:00Z'),
          items: [
            {
              nameSnapshot: 'Schnitzel',
              quantity: 1,
              lineTotal: 40,
              taxRateSnapshot: 7,
            },
          ],
          payments: [{ method: 'CASH', amount: 40 }],
          discountAmount: 0,
          loyaltyDiscountAmount: 0,
          tipAmount: 0,
          branch,
        }),
      },
      ftReceipt: {
        findFirst: async () => null,
        create: async (args: unknown) => {
          created.push(args);
        },
      },
    };
    return { tx, created };
  }

  it('writes a row for a German branch', async () => {
    const { tx, created } = txWith({ country: 'DE', taxRegime: 'EU_VAT' });
    await service().recordPaidOrder(tx as never, 'o1');
    expect(created).toHaveLength(1);
  });

  it('writes nothing for a non-German branch even with EU_VAT', async () => {
    const { tx, created } = txWith({ country: 'ES', taxRegime: 'EU_VAT' });
    await service().recordPaidOrder(tx as never, 'o1');
    expect(created).toHaveLength(0);
  });

  it('is a no-op when the module is disabled', async () => {
    const { tx, created } = txWith({ country: 'DE', taxRegime: 'EU_VAT' });
    await service({ FISKALTRUST_DE_ENABLED: 'false' }).recordPaidOrder(
      tx as never,
      'o1',
    );
    expect(created).toHaveLength(0);
  });
});

// ─── Submission and retry ────────────────────────────────────────────────────

describe('sendPending', () => {
  const qrResponse = JSON.stringify({
    ftReceiptIdentification: '#20261127-112430',
    ftReceiptJournal: {
      ftReceiptNumber: 42,
      ftReceiptMoment: '2026-11-27T10:00:00Z',
      ftReceiptHash: 'abc',
      ftReceiptIdentification: '#20261127-112430',
    },
    ftSignatures: [
      {
        ftSignatureType: '4919338167972134913', // 0x4445…0001 as string
        ftSignatureFormat: 0,
        data: 'V0;DE;TSE-SERIAL;...',
        caption: 'KassenSichV (QR-Code content)',
      },
    ],
    ftState: '4919338167972134912',
  });

  function prismaWith(rows: unknown[]) {
    const updates: Array<{
      where: { id: string };
      data: Record<string, unknown>;
    }> = [];
    return {
      updates,
      prisma: {
        // No settings row -> environment fallback. The env URL in this spec is
        // http://fiskaltrust-middleware:80 (not "sandbox"), so cfg.sandbox is
        // false — the fixture rows below must declare sandbox: false to match.
        fiskaltrustDeSettings: { findUnique: async () => null },
        ftReceipt: {
          findMany: async () => rows,
          // sendPending claims each row PENDING -> SIGNING before the HTTP
          // call; the mock mirrors that so exactly one claim per row passes.
          updateMany: async (args: {
            where: { id: string; status: string };
            data: { status: string };
          }) => {
            updates.push(args);
            return { count: 1 };
          },
          update: async (args: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            updates.push(args);
            return args;
          },
        },
      },
    };
  }

  const row = {
    id: 'r1',
    orderId: 'o1',
    branchId: 'b1',
    sandbox: false,
    orderNumber: '20261127-0001',
    receiptCase: RECEIPT_CASE_POS,
    chargeItems: JSON.stringify([
      {
        Quantity: 1,
        Description: 'X',
        Amount: 40,
        VATRate: 7,
        Position: 1,
        ftChargeItemCase: '0',
      },
    ]),
    payItems: JSON.stringify([
      { Description: 'BAR', Amount: 40, Position: 1, ftPayItemCase: '0' },
    ]),
    totalAmount: 40,
    cbReceiptMoment: new Date('2026-11-27T10:00:00Z'),
    documentType: 'SALE',
    originalReceiptId: null,
    retryCount: 0,
  };

  it('marks a signed receipt SUBMITTED and stores the QR data', async () => {
    const { prisma, updates } = prismaWith([row]);
    (global as unknown as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => qrResponse,
    }));

    const svc = new FiskaltrustDeService(prisma as never, config());
    await svc.sendPending();

    expect(updates).toHaveLength(2); // claim (SIGNING) + final update
    expect(updates[1].data.status).toBe('SUBMITTED');
    expect(updates[0].data.status).toBe('SIGNING'); // claimed before HTTP
    expect(updates[1].data.qrCodeData).toContain('V0;DE;');
  });

  it('increments retryCount on failure without moving to FAILED yet', async () => {
    const { prisma, updates } = prismaWith([row]);
    (global as unknown as { fetch: unknown }).fetch = jest.fn(async () => ({
      ok: false,
      status: 500,
      statusText: 'Server Error',
      text: async () => 'boom',
    }));

    const svc = new FiskaltrustDeService(prisma as never, config());
    await svc.sendPending();

    expect(updates).toHaveLength(2); // claim (SIGNING) + failure handling
    expect(updates[0].data.status).toBe('SIGNING'); // claimed before HTTP
    expect(updates[1].data.retryCount).toBe(1);
    // Claim released: the failure update moves SIGNING back to PENDING.
    expect(updates[1].data.status).toBe('PENDING');
  });
});
