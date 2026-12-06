/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-return -- hand-built Prisma/jest mocks */
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call */
import type { FiskaltrustDeService } from '../fiskaltrust-de/fiskaltrust-de.service';
import { AccountingService } from './accounting.service';

// The fiskaltrust service is stubbed in every accounting spec: the cash
// closing must work with the fiscal module off, and no spec may POST.
const fiscalMock = {
  recordDailyClosing: jest.fn().mockResolvedValue(undefined),
};
const fiscalStub = fiscalMock as unknown as FiskaltrustDeService;

// Guards the bug where report windows were cut at UTC midnight instead of
// the restaurant's local midnight.
describe('AccountingService day windows', () => {
  function setup() {
    const prisma = {
      payment: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      refund: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      expense: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      cashMovement: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const time = { tzForBranch: jest.fn().mockResolvedValue('Asia/Kolkata') };
    return {
      svc: new AccountingService(prisma as never, time as never, fiscalStub),
      prisma,
    };
  }

  it('cuts the cash-close window at local (IST) midnight', async () => {
    const { svc, prisma } = setup();
    await svc.closingPreview('b1', '2026-10-04');
    const range = prisma.payment.aggregate.mock.calls[0][0].where.createdAt;
    expect(range.gte.toISOString()).toBe('2026-10-03T18:30:00.000Z');
    expect(range.lt.toISOString()).toBe('2026-10-04T18:30:00.000Z');
    expect(prisma.refund.aggregate.mock.calls[0][0].where.createdAt).toEqual(
      range,
    );
  });

  it('queues a daily-closing fiscal receipt when a day is closed', async () => {
    const { svc, prisma } = setup();
    (prisma as any).cashClosing = {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (a: any) => a.data),
    };
    (prisma as any).periodClosing = {
      findFirst: jest.fn().mockResolvedValue(null),
    };
    fiscalMock.recordDailyClosing.mockClear();
    await svc.closeDay('b1', 'u1', {
      businessDate: '2026-10-04',
      openingFloat: 100,
      countedCash: 100,
    });
    expect((prisma as any).cashClosing.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ closedById: 'u1' }),
      }),
    );
    expect(fiscalMock.recordDailyClosing).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: 'b1', businessDate: '2026-10-04' }),
    );
  });

  it('includes pay-ins and payouts in the closing preview', async () => {
    const { svc, prisma } = setup();
    prisma.cashMovement.findMany.mockResolvedValue([
      { kind: 'PAY_IN', amount: '500' },
      { kind: 'PAYOUT', amount: '300' },
    ]);
    const r = await svc.closingPreview('b1', '2026-10-04', 1000);
    expect(r.payIns).toBe(500);
    expect(r.payouts).toBe(300);
    expect(r.expectedCash).toBe(1200);
  });

  // Guards a reported "refund counted twice" bug that the code did not have:
  // expectedCash() receives the GROSS cash sales and subtracts cash refunds
  // once. Locking the arithmetic here stops a future "fix" from subtracting
  // them a second time on the already-netted cashSales field.
  it('subtracts cash refunds exactly once from expected cash', async () => {
    const { svc, prisma } = setup();
    prisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 1000 } });
    prisma.refund.aggregate.mockResolvedValue({ _sum: { amount: 200 } });
    prisma.expense.aggregate.mockResolvedValue({ _sum: { amount: 100 } });
    const r = await svc.closingPreview('b1', '2026-10-04', 50);
    // 50 float + 1000 sales - 200 refunds - 100 expenses = 750
    expect(r.expectedCash).toBe(750);
    // The reported field is net; the components are exposed for auditing.
    expect(r.cashSales).toBe(800);
    expect(r.cashSalesGross).toBe(1000);
    expect(r.cashRefunds).toBe(200);
  });
});

describe('AccountingService reports', () => {
  function setup() {
    const prisma = {
      order: {
        aggregate: jest.fn().mockResolvedValue({
          _sum: { totalAmount: 1000, tipAmount: 0, taxAmount: 0 },
          _count: { _all: 1 },
        }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'o1',
            totalAmount: 100,
            subtotal: 100,
            discountAmount: 0,
            loyaltyDiscountAmount: 0,
            items: [
              { id: 'li1', quantity: 1, lineTotal: 100, taxRateSnapshot: 18 },
            ],
          },
        ]),
      },
      refund: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        findMany: jest
          .fn()
          .mockResolvedValue([{ orderId: 'o1', amount: 50, stockReturns: [] }]),
      },
      expense: {
        groupBy: jest.fn().mockResolvedValue([]),
        create: jest.fn(async (a: any) => a.data),
      },
      cashClosing: { findUnique: jest.fn().mockResolvedValue(null) },
      cashMovement: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      periodClosing: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async (a: any) => a.data),
      },
      payrollRun: {
        findMany: jest.fn().mockResolvedValue([
          {
            lines: [
              {
                netPay: 100,
                tipShare: 10,
                basePay: 80,
                unpaidLeaveDeduction: 0,
              },
            ],
          },
        ]),
      },
    };
    const time = { tzForBranch: jest.fn().mockResolvedValue('Asia/Kolkata') };
    return {
      svc: new AccountingService(prisma as never, time as never, fiscalStub),
      prisma,
    };
  }

  it('keeps paid payroll in P&L and uses net pay net of tips', async () => {
    const { svc, prisma } = setup();
    const r = await svc.profitAndLoss('b1', '2026-10-01', '2026-10-31');
    expect(prisma.payrollRun.findMany.mock.calls[0][0].where.status).toEqual({
      in: ['FINALIZED', 'PAID'],
    });
    expect(r.payrollCost).toBe(90);
  });

  it('reduces GST taxable value and tax by refunded amounts', async () => {
    const { svc } = setup();
    const r = await svc.gstReport('b1', '2026-10-01', '2026-10-31');
    expect(r.totalTaxable).toBe(42.37);
    expect(r.totalTax).toBe(7.63);
  });

  it('does not reduce GST taxable value by loyalty points (they are tender)', async () => {
    const { svc, prisma } = setup();
    prisma.order.findMany.mockResolvedValue([
      {
        id: 'o1',
        totalAmount: 80,
        subtotal: 100,
        discountAmount: 0,
        loyaltyDiscountAmount: 20,
        items: [
          { id: 'li1', quantity: 1, lineTotal: 100, taxRateSnapshot: 18 },
        ],
      },
    ]);
    prisma.refund.findMany.mockResolvedValue([]);
    const r = await svc.gstReport('b1', '2026-10-01', '2026-10-31');
    // The bill stored 15.25 of tax on the 100 line; redeeming 20 of loyalty
    // points is a tender, so the report must still show that tax.
    expect(r.totalTax).toBe(15.25);
  });

  // The bug this replaces: a single refund ratio was applied to every rate on
  // the bill, so returning a 19% drink also cut the 7% food bucket. Itemised
  // returns must reverse only the returned item's rate.
  it('reverses a returned item on its own rate bucket, not across the bill', async () => {
    const { svc, prisma } = setup();
    prisma.order.findMany.mockResolvedValue([
      {
        id: 'o1',
        totalAmount: 119,
        subtotal: 119,
        discountAmount: 0,
        loyaltyDiscountAmount: 0,
        items: [
          { id: 'food', quantity: 1, lineTotal: 107, taxRateSnapshot: 7 },
          { id: 'drink', quantity: 2, lineTotal: 24, taxRateSnapshot: 19 },
        ],
      },
    ]);
    // One drink returned: 12 cash, tied to the 19% line only.
    prisma.refund.findMany.mockResolvedValue([
      {
        orderId: 'o1',
        amount: 12,
        stockReturns: [{ orderItemId: 'drink', quantity: 1 }],
      },
    ]);
    const r = await svc.gstReport('b1', '2026-10-01', '2026-10-31');
    const by = Object.fromEntries(r.rows.map((row) => [row.ratePercent, row]));
    // Food (7%) untouched: 107 gross, tax 107*7/107 = 7.00
    expect(by[7].total).toBe(107);
    expect(by[7].tax).toBe(7);
    // Drink (19%): one of two returned, so 12 gross left, tax 12*19/119 = 1.92
    expect(by[19].total).toBe(12);
    expect(by[19].tax).toBe(1.92);
  });

  it('refuses a cash expense on an already closed day', async () => {
    const { svc, prisma } = setup();
    prisma.cashClosing.findUnique.mockResolvedValue({ id: 'close1' });
    await expect(
      svc.createExpense('b1', 'u1', {
        spentOn: '2026-10-04',
        category: 'Other',
        amount: 500,
        note: null,
        paidFromCash: true,
      } as never),
    ).rejects.toThrow(/already closed/);
    expect(prisma.expense.create).not.toHaveBeenCalled();
  });

  it('records a payout and blocks movements on a closed day', async () => {
    const { svc, prisma } = setup();
    (prisma as any).cashMovement = {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async (a: any) => a.data),
      findFirst: jest.fn().mockResolvedValue(null),
    };
    await svc.createMovement('b1', 'u1', {
      businessDate: '2026-10-04',
      kind: 'PAYOUT',
      amount: 200,
      reason: 'Safe drop',
    } as never);
    expect((prisma as any).cashMovement.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ kind: 'PAYOUT', amount: 200 }),
      }),
    );

    prisma.cashClosing.findUnique.mockResolvedValue({ id: 'close1' });
    await expect(
      svc.createMovement('b1', 'u1', {
        businessDate: '2026-10-04',
        kind: 'PAY_IN',
        amount: 100,
        reason: 'Change fund',
      } as never),
    ).rejects.toThrow(/already closed/);
    expect((prisma as any).cashMovement.create).toHaveBeenCalledTimes(1);
  });

  it('locks a month period and blocks days inside it', async () => {
    const { svc, prisma } = setup();
    (prisma as any).order = {
      aggregate: jest.fn().mockResolvedValue({
        _sum: { totalAmount: 1000, tipAmount: 0, taxAmount: 0 },
        _count: { _all: 1 },
      }),
    };
    (prisma as any).refund.aggregate = jest
      .fn()
      .mockResolvedValue({ _sum: { amount: 0 } });
    (prisma as any).cashMovement.aggregate = jest
      .fn()
      .mockResolvedValue({ _sum: { amount: 0 } });
    (prisma as any).cashClosing.findMany = jest.fn().mockResolvedValue([]);
    const locked = await svc.lockPeriod('b1', 'u1', {
      periodKind: 'MONTHLY',
      periodStart: '2026-10-01',
    } as never);
    expect(locked.periodStart.toISOString().slice(0, 10)).toBe('2026-10-01');
    expect(locked.periodEnd.toISOString().slice(0, 10)).toBe('2026-10-31');
    expect((prisma as any).periodClosing.create).toHaveBeenCalledTimes(1);

    // Second lock of the same period is rejected.
    (prisma as any).periodClosing.findUnique.mockResolvedValue({ id: 'pc1' });
    await expect(
      svc.lockPeriod('b1', 'u1', {
        periodKind: 'MONTHLY',
        periodStart: '2026-10-01',
      } as never),
    ).rejects.toThrow(/already locked/);

    // Days inside a locked period are frozen for cash movements.
    (prisma as any).periodClosing.findUnique.mockResolvedValue(null);
    (prisma as any).periodClosing.findFirst.mockResolvedValue({
      id: 'pc1',
      periodKind: 'MONTHLY',
    });
    await expect(
      svc.createMovement('b1', 'u1', {
        businessDate: '2026-10-04',
        kind: 'PAY_IN',
        amount: 100,
        reason: 'Change fund',
      } as never),
    ).rejects.toThrow(/locked monthly closing/);
  });

  it('rejects a yearly lock that does not start on January 1st', async () => {
    const { svc } = setup();
    await expect(
      svc.lockPeriod('b1', 'u1', {
        periodKind: 'YEARLY',
        periodStart: '2026-04-01',
      } as never),
    ).rejects.toThrow(/January 1st/);
  });
});
