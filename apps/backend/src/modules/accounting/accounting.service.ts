import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type {
  CashClosingDto,
  CashMovementDto,
  ExpenseDto,
  PeriodClosingDto,
} from '@tellerklar-restaurant/types';
import { Prisma } from '@prisma/client';
import { localDate, zonedRange } from '../../common/time';
import { BranchTimeService } from '../../common/services/branch-time.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FiskaltrustDeService } from '../fiskaltrust-de/fiskaltrust-de.service';
import {
  expectedCash,
  gstSummary,
  netCashMovements,
  round2,
} from './accounting.calc';
import {
  imbalances,
  JOURNAL_COLUMNS,
  salesVoucher,
  toRows,
  twoLine,
  type DaySales,
  type JournalLine,
} from './journal';

const dayStart = (d: string) => new Date(`${d}T00:00:00.000Z`);
const dayAfter = (d: string) => new Date(dayStart(d).getTime() + 86_400_000);
const isoDateOf = (d: Date) => d.toISOString().slice(0, 10);

@Injectable()
export class AccountingService {
  private readonly logger = new Logger(AccountingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly time: BranchTimeService,
    private readonly fiscal: FiskaltrustDeService,
  ) {}

  // --- Expenses ------------------------------------------------------------

  listExpenses(branchId: string, from: string, to: string) {
    return this.prisma.expense.findMany({
      where: { branchId, spentOn: { gte: dayStart(from), lte: dayStart(to) } },
      orderBy: [{ spentOn: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    });
  }

  /**
   * Someone who may approve expenses records them as approved at once (as before this existed). Everyone else
   * submits a PENDING expense that counts nowhere until an approver decides. A repeat of the same
   * clientRequestId returns the first expense, so a retry or double tap never adds a second.
   */
  async createExpense(
    branchId: string,
    userId: string,
    dto: ExpenseDto,
    canApprove = true,
  ) {
    if (dto.clientRequestId) {
      const prior = await this.prisma.expense.findUnique({
        where: { clientRequestId: dto.clientRequestId },
      });
      if (prior) return prior.branchId === branchId ? prior : this.clash();
    }
    if (dto.paidFromCash) await this.assertDayOpen(branchId, dto.spentOn);
    try {
      return await this.prisma.expense.create({
        data: {
          branchId,
          createdById: userId,
          spentOn: dayStart(dto.spentOn),
          category: dto.category,
          amount: dto.amount,
          note: dto.note,
          paidFromCash: dto.paidFromCash,
          clientRequestId: dto.clientRequestId,
          ...(canApprove
            ? {
                status: 'APPROVED' as const,
                decidedById: userId,
                decidedAt: new Date(),
              }
            : { status: 'PENDING' as const }),
        },
      });
    } catch (e) {
      if (
        dto.clientRequestId &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const prior = await this.prisma.expense.findUnique({
          where: { clientRequestId: dto.clientRequestId },
        });
        if (prior?.branchId === branchId) return prior;
      }
      throw e;
    }
  }

  private clash(): never {
    throw new ConflictException('That request id was already used');
  }

  /** Expenses waiting for a decision, oldest first, with who submitted them. */
  pendingExpenses(branchId: string) {
    return this.prisma.expense.findMany({
      where: { branchId, status: 'PENDING' },
      include: { createdBy: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
  }

  /** What one person submitted, with the decision, so they can see what happened to it. */
  myExpenses(branchId: string, userId: string) {
    return this.prisma.expense.findMany({
      where: { branchId, createdById: userId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  /**
   * Approve or reject a PENDING expense, once. The conditional update means two approvers (or a double click)
   * cannot both decide it. Rejecting a petty cash voucher's expense puts its money back into the box.
   */
  async decideExpense(
    branchId: string,
    id: string,
    deciderId: string,
    approve: boolean,
    note?: string,
  ) {
    if (!approve && !note?.trim())
      throw new BadRequestException('Say why the expense is rejected');
    const expense = await this.prisma.expense.findFirst({
      where: { id, branchId },
    });
    if (!expense) throw new NotFoundException('Expense not found');
    if (approve && expense.paidFromCash)
      await this.assertDayOpen(
        branchId,
        expense.spentOn.toISOString().slice(0, 10),
      );
    return this.prisma.$transaction(async (tx) => {
      const done = await tx.expense.updateMany({
        where: { id, branchId, status: 'PENDING' },
        data: {
          status: approve ? 'APPROVED' : 'REJECTED',
          decidedById: deciderId,
          decidedAt: new Date(),
          decisionNote: note?.trim() || null,
        },
      });
      if (done.count === 0)
        throw new ConflictException('That expense was already decided');
      if (!approve) {
        const voucher = await tx.pettyCashEntry.findUnique({
          where: { expenseId: id },
        });
        if (voucher) {
          await tx.pettyCashEntry.create({
            data: {
              branchId,
              kind: 'ADJUSTMENT',
              delta: voucher.delta.negated(),
              note: `Voucher rejected: ${note?.trim()}`,
              createdById: deciderId,
            },
          });
        }
      }
      return tx.expense.findUniqueOrThrow({ where: { id } });
    });
  }

  async deleteExpense(branchId: string, id: string) {
    const expense = await this.prisma.expense.findFirst({
      where: { id, branchId },
    });
    if (!expense) throw new NotFoundException('Expense not found');
    if (expense.paidFromCash) {
      await this.assertDayOpen(
        branchId,
        expense.spentOn.toISOString().slice(0, 10),
      );
    }
    await this.prisma.expense.delete({ where: { id } });
    return { ok: true };
  }

  // --- Accounting export ---------------------------------------------------

  /**
   * A balanced double-entry journal for the period, for an accountant or any accounting package's import: daily sales
   * by payment method, refunds, approved expenses, supplier invoices and payments, and purchase returns. Throws
   * rather than hand out a file that does not balance.
   */
  async journalExport(branchId: string, from: string, to: string) {
    const tz = await this.time.tzForBranch(branchId);
    const range = zonedRange(from, to, tz);
    const day = (d: Date) => localDate(d, tz);
    const dec = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

    const [orders, refunds, expenses, invoices, payments, returns] =
      await Promise.all([
        this.prisma.order.findMany({
          where: { branchId, status: 'PAID', billedAt: range },
          select: {
            billedAt: true,
            taxAmount: true,
            tipAmount: true,
            deliveryFee: true,
            payments: { select: { method: true, amount: true } },
          },
        }),
        this.prisma.refund.findMany({
          where: { order: { branchId }, createdAt: range },
          select: { id: true, createdAt: true, amount: true, method: true },
        }),
        this.prisma.expense.findMany({
          where: {
            branchId,
            // Which expenses actually moved cash by the export date?
            //  - APPROVED: always (a till expense counts from approval).
            //  - PENDING with a petty-cash ledger row: also yes — voucher()
            //    debits the box the moment it is written, before approval; a
            //    rejection reverses it with an ADJUSTMENT.
            //  - PENDING without one (a till expense awaiting approval): no —
            //    the cash has not left yet, so counting it would understate
            //    the till and break the journal against the cash close.
            OR: [
              { status: 'APPROVED' },
              { status: 'PENDING', pettyCashEntry: { isNot: null } },
            ],
            spentOn: { gte: dayStart(from), lte: dayStart(to) },
          },
          include: { pettyCashEntry: { select: { id: true } } },
        }),
        this.prisma.supplierInvoice.findMany({
          where: {
            branchId,
            status: { not: 'CANCELLED' },
            invoiceDate: range,
          },
          include: { supplier: { select: { name: true } } },
        }),
        this.prisma.supplierPayment.findMany({
          where: { branchId, paidAt: range },
          include: {
            supplierInvoice: {
              select: {
                invoiceNumber: true,
                supplier: { select: { name: true } },
              },
            },
          },
        }),
        this.prisma.purchaseReturn.findMany({
          where: { branchId, createdAt: range },
          include: { supplier: { select: { name: true } } },
        }),
      ]);

    const lines: JournalLine[] = [];
    const days = new Map<string, DaySales>();
    for (const o of orders) {
      const k = day(o.billedAt!);
      const d: DaySales = days.get(k) ?? {
        date: k,
        byMethod: new Map(),
        tax: dec(0),
        tips: dec(0),
        delivery: dec(0),
        orders: 0,
      };
      d.orders += 1;
      d.tax = d.tax.plus(o.taxAmount);
      d.tips = d.tips.plus(o.tipAmount);
      d.delivery = d.delivery.plus(o.deliveryFee);
      for (const p of o.payments)
        d.byMethod.set(
          p.method,
          (d.byMethod.get(p.method) ?? dec(0)).plus(p.amount),
        );
      days.set(k, d);
    }
    for (const d of days.values()) lines.push(...salesVoucher(d));
    const receipt = (m: string) =>
      m === 'CASH' ? 'Cash in hand' : `Receipts - ${m}`;
    for (const r of refunds)
      lines.push(
        ...twoLine(
          day(r.createdAt),
          'Refund',
          `REFUND-${r.id.slice(-8)}`,
          'Sales returns',
          receipt(r.method),
          r.amount,
          'Refund to guest',
        ),
      );
    for (const e of expenses)
      lines.push(
        ...twoLine(
          e.spentOn.toISOString().slice(0, 10),
          'Expense',
          `EXP-${e.id.slice(-8)}`,
          `Expense: ${e.category}`,
          e.paidFromCash
            ? 'Cash in hand'
            : e.pettyCashEntry
              ? 'Petty cash'
              : 'Paid from bank or other',
          e.amount,
          e.note ?? '',
        ),
      );
    for (const i of invoices)
      lines.push(
        ...twoLine(
          day(i.invoiceDate),
          'Purchase',
          i.invoiceNumber,
          'Purchases',
          `Supplier: ${i.supplier.name}`,
          i.totalAmount,
          'Supplier invoice',
        ),
      );
    for (const p of payments)
      lines.push(
        ...twoLine(
          day(p.paidAt),
          'Supplier payment',
          `PAY-${p.id.slice(-8)}`,
          `Supplier: ${p.supplierInvoice.supplier.name}`,
          receipt(p.paymentMethod),
          p.amount,
          `Invoice ${p.supplierInvoice.invoiceNumber}`,
        ),
      );
    for (const r of returns)
      lines.push(
        ...twoLine(
          day(r.createdAt),
          'Purchase return',
          r.returnNumber,
          `Supplier: ${r.supplier.name}`,
          'Purchases',
          r.totalAmount,
          r.reason,
        ),
      );

    const bad = imbalances(lines);
    if (bad.size > 0)
      throw new BadRequestException(
        `The journal does not balance for ${[...bad.keys()].slice(0, 3).join(', ')}; nothing was exported`,
      );
    return {
      key: 'journal',
      title: 'Accounting journal',
      columns: JOURNAL_COLUMNS,
      rows: toRows(lines),
    };
  }

  // --- Daily cash closing --------------------------------------------------

  /** What the till should hold for a day, before anyone counts it. */
  async closingPreview(branchId: string, date: string, openingFloat = 0) {
    const from = dayStart(date); // @db.Date column: a plain calendar date
    const range = zonedRange(date, date, await this.time.tzForBranch(branchId));
    const [sales, refunds, expenses, movements] = await Promise.all([
      this.prisma.payment.aggregate({
        where: {
          method: 'CASH',
          createdAt: range,
          order: { branchId },
        },
        _sum: { amount: true },
      }),
      this.prisma.refund.aggregate({
        where: {
          method: 'CASH',
          createdAt: range,
          order: { branchId },
        },
        _sum: { amount: true },
      }),
      this.prisma.expense.aggregate({
        where: {
          branchId,
          spentOn: from,
          paidFromCash: true,
          status: 'APPROVED',
        },
        _sum: { amount: true },
      }),
      this.prisma.cashMovement.findMany({
        where: { branchId, businessDate: from },
        select: { kind: true, amount: true },
      }),
    ]);
    const cashSales = Number(sales._sum.amount ?? 0);
    const cashRefunds = Number(refunds._sum.amount ?? 0);
    const cashExpenses = Number(expenses._sum.amount ?? 0);
    const netMovements = netCashMovements(
      movements.map((m) => ({ kind: m.kind, amount: Number(m.amount) })),
    );

    return {
      businessDate: date,
      openingFloat,
      // Kept for existing consumers (the UI labels it "net of cash refunds"):
      // refunds are subtracted from gross cash sales exactly once, here.
      cashSales: round2(cashSales - cashRefunds),
      // The two components of the line above, so nobody has to guess whether
      // cashSales is gross or net when auditing or re-deriving expectedCash.
      cashSalesGross: round2(cashSales),
      cashRefunds: round2(cashRefunds),
      cashExpenses: round2(cashExpenses),
      payIns: round2(
        movements
          .filter((m) => m.kind === 'PAY_IN')
          .reduce((s, m) => s + Number(m.amount), 0),
      ),
      payouts: round2(
        movements
          .filter((m) => m.kind === 'PAYOUT')
          .reduce((s, m) => s + Number(m.amount), 0),
      ),
      expectedCash: expectedCash(
        openingFloat,
        cashSales,
        cashRefunds,
        cashExpenses,
        netMovements,
      ),
    };
  }

  async closeDay(branchId: string, userId: string, dto: CashClosingDto) {
    await this.assertDayOpen(branchId, dto.businessDate);
    const existing = await this.prisma.cashClosing.findUnique({
      where: {
        branchId_businessDate: {
          branchId,
          businessDate: dayStart(dto.businessDate),
        },
      },
    });
    if (existing) throw new BadRequestException('This day is already closed');
    const p = await this.closingPreview(
      branchId,
      dto.businessDate,
      dto.openingFloat,
    );
    // KassenSichV: closing the till creates a daily-closing receipt
    // (0x4445…0007) in the fiskaltrust queue. Best-effort: the cash closing
    // must succeed even when the fiscal module is off or the middleware is
    // down — the pending row is retried by the 5-minute worker.
    const closing = await this.prisma.cashClosing.create({
      data: {
        branchId,
        businessDate: dayStart(dto.businessDate),
        openingFloat: dto.openingFloat,
        cashSales: p.cashSales,
        cashExpenses: p.cashExpenses,
        expectedCash: p.expectedCash,
        countedCash: dto.countedCash,
        variance: round2(dto.countedCash - p.expectedCash),
        note: dto.note,
        closedById: userId,
      },
    });
    try {
      await this.fiscal.recordDailyClosing({
        branchId,
        businessDate: dto.businessDate,
        cashSales: p.cashSales,
        cashExpenses: p.cashExpenses,
        payIns: p.payIns,
        payouts: p.payouts,
      });
    } catch (err) {
      // Never block the cash closing on the fiscal queue; the pending row
      // either exists already (idempotent) or the error is transient.
      this.logger.warn(
        `Daily-closing receipt for ${dto.businessDate} not queued: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return closing;
  }

  listClosings(branchId: string) {
    return this.prisma.cashClosing.findMany({
      where: { branchId },
      orderBy: { businessDate: 'desc' },
      take: 60,
    });
  }

  // --- Cash movements (pay-in / payout) -------------------------------------

  /** A movement on a closed day would change the day's expected cash after
   * the count was signed — block it like a post-close cash expense. Also
   * blocks days inside a locked month/year period. */
  private async assertDayOpen(branchId: string, businessDate: string) {
    const date = dayStart(businessDate);
    const closed = await this.prisma.cashClosing.findUnique({
      where: {
        branchId_businessDate: {
          branchId,
          businessDate: date,
        },
      },
    });
    if (closed) throw new BadRequestException('That day is already closed');
    const locked = await this.prisma.periodClosing.findFirst({
      where: {
        branchId,
        periodStart: { lte: date },
        periodEnd: { gte: date },
      },
      select: { id: true, periodKind: true },
    });
    if (locked)
      throw new BadRequestException(
        `That day is inside a locked ${locked.periodKind.toLowerCase()} closing`,
      );
  }

  async listMovements(branchId: string, from: string, to: string) {
    return this.prisma.cashMovement.findMany({
      where: {
        branchId,
        businessDate: { gte: dayStart(from), lte: dayStart(to) },
      },
      orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    });
  }

  async createMovement(branchId: string, userId: string, dto: CashMovementDto) {
    await this.assertDayOpen(branchId, dto.businessDate);
    return this.prisma.cashMovement.create({
      data: {
        branchId,
        businessDate: dayStart(dto.businessDate),
        kind: dto.kind,
        amount: dto.amount,
        reason: dto.reason,
        note: dto.note,
        recordedById: userId,
        clientRequestId: dto.clientRequestId,
      },
    });
  }

  async deleteMovement(branchId: string, id: string) {
    const movement = await this.prisma.cashMovement.findFirst({
      where: { id, branchId },
    });
    if (!movement) throw new NotFoundException('Cash movement not found');
    await this.assertDayOpen(
      branchId,
      movement.businessDate.toISOString().slice(0, 10),
    );
    await this.prisma.cashMovement.delete({ where: { id } });
    return { ok: true };
  }

  // --- Monthly / yearly period closings -------------------------------------

  /** A month or year span, validated against the chosen period kind. */
  private static periodSpan(
    periodKind: 'MONTHLY' | 'YEARLY',
    periodStart: string,
  ): { from: string; to: string } {
    const [y, m] = periodStart.split('-').map(Number);
    if (periodKind === 'MONTHLY') {
      if (Number(periodStart.slice(8, 10)) !== 1)
        throw new BadRequestException(
          'periodStart must be the first day of the month',
        );
      const last = new Date(Date.UTC(y, m, 0));
      return { from: periodStart, to: isoDateOf(last) };
    }
    if (m !== 1 || Number(periodStart.slice(8, 10)) !== 1)
      throw new BadRequestException(
        'periodStart must be January 1st for a yearly closing',
      );
    return { from: periodStart, to: `${y}-12-31` };
  }

  listPeriodClosings(branchId: string) {
    return this.prisma.periodClosing.findMany({
      where: { branchId },
      orderBy: { periodStart: 'desc' },
      take: 60,
    });
  }

  async lockPeriod(branchId: string, userId: string, dto: PeriodClosingDto) {
    const { from, to } = AccountingService.periodSpan(
      dto.periodKind,
      dto.periodStart,
    );
    const existing = await this.prisma.periodClosing.findUnique({
      where: {
        branchId_periodKind_periodStart: {
          branchId,
          periodKind: dto.periodKind,
          periodStart: dayStart(dto.periodStart),
        },
      },
    });
    if (existing)
      throw new BadRequestException('This period is already locked');

    // Snapshot the P&L figures via the existing report maths, over the whole
    // period, in the branch's own calendar.
    const tz = await this.time.tzForBranch(branchId);
    const range = zonedRange(from, to, tz);
    const [orders, refunds, expenses, runs, payInsAgg, payoutAgg, closings] =
      await Promise.all([
        this.prisma.order.aggregate({
          where: { branchId, status: 'PAID', billedAt: range },
          _sum: { totalAmount: true, tipAmount: true, taxAmount: true },
          _count: { _all: true },
        }),
        this.prisma.refund.aggregate({
          where: { createdAt: range, order: { branchId } },
          _sum: { amount: true },
        }),
        this.prisma.expense.groupBy({
          by: ['category'],
          where: {
            branchId,
            spentOn: { gte: dayStart(from), lt: dayAfter(to) },
          },
          _sum: { amount: true },
        }),
        this.prisma.payrollRun.findMany({
          where: {
            branchId,
            status: { in: ['FINALIZED', 'PAID'] },
            periodEnd: { gte: dayStart(from), lt: dayAfter(to) },
          },
          include: { lines: true },
        }),
        this.prisma.cashMovement.aggregate({
          where: {
            branchId,
            businessDate: { gte: dayStart(from), lte: dayStart(to) },
            kind: 'PAY_IN',
          },
          _sum: { amount: true },
        }),
        this.prisma.cashMovement.aggregate({
          where: {
            branchId,
            businessDate: { gte: dayStart(from), lte: dayStart(to) },
            kind: 'PAYOUT',
          },
          _sum: { amount: true },
        }),
        this.prisma.cashClosing.findMany({
          where: {
            branchId,
            businessDate: { gte: dayStart(from), lte: dayStart(to) },
          },
          select: { variance: true, cashSales: true, cashExpenses: true },
        }),
      ]);
    const collected =
      Number(orders._sum.totalAmount ?? 0) - Number(orders._sum.tipAmount ?? 0);
    const tax = Number(orders._sum.taxAmount ?? 0);
    const refunded = Number(refunds._sum.amount ?? 0);
    const netSales = round2(collected - tax - refunded);
    const totalExpenses = round2(
      expenses.reduce((s, e) => s + Number(e._sum.amount ?? 0), 0),
    );
    const payrollCost = round2(
      runs
        .flatMap((r) => r.lines)
        .reduce((s, l) => s + Number(l.netPay) - Number(l.tipShare), 0),
    );
    const netProfit = round2(netSales - totalExpenses - payrollCost);

    return this.prisma.periodClosing.create({
      data: {
        branchId,
        periodKind: dto.periodKind,
        periodStart: dayStart(dto.periodStart),
        periodEnd: dayStart(to),
        netSales,
        taxCollected: round2(tax),
        refunds: round2(refunded),
        totalExpenses,
        payrollCost,
        cashSales: round2(
          closings.reduce((s, c) => s + Number(c.cashSales ?? 0), 0),
        ),
        cashExpenses: round2(
          closings.reduce((s, c) => s + Number(c.cashExpenses ?? 0), 0),
        ),
        payIns: round2(Number(payInsAgg._sum.amount ?? 0)),
        payouts: round2(Number(payoutAgg._sum.amount ?? 0)),
        cashVariance: round2(
          closings.reduce((s, c) => s + Number(c.variance ?? 0), 0),
        ),
        netProfit,
        note: dto.note,
        lockedById: userId,
      },
    });
  }

  // --- Reports -------------------------------------------------------------

  /** Profit & loss for a period (cash-basis on bills paid in the period). */
  async profitAndLoss(branchId: string, from: string, to: string) {
    const f = dayStart(from); // date columns (expenses, payroll periods)
    const t = dayAfter(to);
    const range = zonedRange(from, to, await this.time.tzForBranch(branchId));
    const [orders, refunds, expenses, runs] = await Promise.all([
      this.prisma.order.aggregate({
        where: { branchId, status: 'PAID', billedAt: range },
        _sum: { totalAmount: true, tipAmount: true, taxAmount: true },
        _count: { _all: true },
      }),
      this.prisma.refund.aggregate({
        where: { createdAt: range, order: { branchId } },
        _sum: { amount: true },
      }),
      this.prisma.expense.groupBy({
        by: ['category'],
        where: {
          branchId,
          status: 'APPROVED',
          spentOn: { gte: f, lt: t },
        },
        _sum: { amount: true },
        orderBy: { category: 'asc' },
      }),
      this.prisma.payrollRun.findMany({
        where: {
          branchId,
          // A run disappears from the P&L the moment it is paid if only
          // FINALIZED is selected. Approved runs stay a cost after payment.
          status: { in: ['FINALIZED', 'PAID'] },
          periodEnd: { gte: f, lt: t },
        },
        include: { lines: true },
      }),
    ]);

    // Tips belong to staff, not the restaurant, so they are excluded from
    // revenue (and from payroll cost below).
    const collected =
      Number(orders._sum.totalAmount ?? 0) - Number(orders._sum.tipAmount ?? 0);
    const tax = Number(orders._sum.taxAmount ?? 0);
    const refunded = Number(refunds._sum.amount ?? 0);
    const netSales = round2(collected - tax - refunded);
    const expenseRows = expenses.map((e) => ({
      category: e.category,
      amount: round2(Number(e._sum.amount ?? 0)),
    }));
    const totalExpenses = round2(expenseRows.reduce((s, e) => s + e.amount, 0));
    const payrollCost = round2(
      runs
        .flatMap((r) => r.lines)
        .reduce(
          // netPay is the authoritative figure after approved allowances,
          // bonus, late/absence and other deductions. Tips are staff money,
          // already excluded from revenue above, so exclude them here too.
          (s, l) => s + Number(l.netPay) - Number(l.tipShare),
          0,
        ),
    );
    return {
      from,
      to,
      orders: orders._count._all,
      grossCollected: round2(collected),
      taxCollected: round2(tax),
      refunds: round2(refunded),
      netSales,
      expenses: expenseRows,
      totalExpenses,
      payrollCost,
      netProfit: round2(netSales - totalExpenses - payrollCost),
    };
  }

  async gstReport(branchId: string, from: string, to: string) {
    const range = zonedRange(from, to, await this.time.tzForBranch(branchId));
    const [orders, refunds] = await Promise.all([
      this.prisma.order.findMany({
        where: { branchId, status: 'PAID', billedAt: range },
        select: {
          id: true,
          totalAmount: true,
          subtotal: true,
          discountAmount: true,
          loyaltyDiscountAmount: true,
          items: {
            select: {
              id: true,
              quantity: true,
              lineTotal: true,
              taxRateSnapshot: true,
            },
          },
        },
      }),
      // Per-refund detail, not a per-order sum: a refund that returns a specific
      // item must reduce THAT item's rate bucket, not every rate on the bill.
      this.prisma.refund.findMany({
        where: { createdAt: range, order: { branchId } },
        select: {
          orderId: true,
          amount: true,
          stockReturns: { select: { orderItemId: true, quantity: true } },
        },
      }),
    ]);

    // orderId -> { cash, returnedUnits: Map<orderItemId, qty> }
    const byOrder = new Map<
      string,
      { cash: number; returned: Map<string, number> }
    >();
    for (const r of refunds) {
      const entry = byOrder.get(r.orderId) ?? { cash: 0, returned: new Map() };
      entry.cash = round2(entry.cash + Number(r.amount));
      for (const sr of r.stockReturns) {
        entry.returned.set(
          sr.orderItemId,
          (entry.returned.get(sr.orderItemId) ?? 0) + sr.quantity,
        );
      }
      byOrder.set(r.orderId, entry);
    }

    const lines = orders.flatMap((o) => {
      const subtotal = Number(o.subtotal);
      // Loyalty points are tender, not a price reduction: computeBill() keeps
      // them out of the stored tax, so reducing the taxable value here would
      // make this report disagree with what was actually charged on the bill.
      const charged = subtotal - Number(o.discountAmount);
      const chargedFactor = subtotal > 0 ? Math.max(0, charged) / subtotal : 1;
      const refund = byOrder.get(o.id);

      // Per-line charged amount after the order-level discount, which
      // computeBill spreads proportionally over the lines.
      const rows = o.items.map((i) => {
        const lineTotal = Number(i.lineTotal);
        return {
          id: i.id,
          quantity: Number(i.quantity ?? 1) || 1,
          taxRatePercent: Number(i.taxRateSnapshot),
          lineTotal,
          chargedLine: lineTotal * chargedFactor,
          reversal: 0,
        };
      });

      if (refund && refund.cash > 0) {
        // 1) Itemised returns reduce exactly the returned units on their own
        //    line, so a returned 19% drink lowers the 19% bucket only.
        for (const row of rows) {
          const returnedQty = refund.returned.get(row.id) ?? 0;
          if (returnedQty <= 0) continue;
          const frac = Math.min(1, returnedQty / row.quantity);
          row.reversal = round2(row.chargedLine * frac);
        }
        // 2) The rest of the refunded cash (money-only partial refunds, price
        //    corrections, tips) is spread over what is left, proportionally.
        const itemised = round2(rows.reduce((s, r) => s + r.reversal, 0));
        const leftover = round2(refund.cash - itemised);
        if (leftover > 0) {
          const remaining = rows.map((r) =>
            Math.max(0, round2(r.chargedLine - r.reversal)),
          );
          const remainingSum = round2(remaining.reduce((s, v) => s + v, 0));
          const basis =
            remainingSum > 0 ? remaining : rows.map((r) => r.chargedLine);
          const basisSum = round2(basis.reduce((s, v) => s + v, 0));
          if (basisSum > 0) {
            rows.forEach((row, idx) => {
              row.reversal = round2(
                row.reversal + (leftover * basis[idx]) / basisSum,
              );
            });
          }
        }
        // 3) Never reverse more than the line actually earned.
        for (const row of rows) {
          row.reversal = Math.min(row.reversal, Math.max(0, row.chargedLine));
        }
      }

      return rows.map((row) => ({
        lineTotal: row.lineTotal,
        taxRatePercent: row.taxRatePercent,
        // Effective factor: what is left of the line after its own reversal,
        // relative to the raw line total (gstSummary multiplies by it).
        factor:
          row.lineTotal > 0
            ? Math.max(0, row.chargedLine - row.reversal) / row.lineTotal
            : 0,
      }));
    });
    return { from, to, orders: orders.length, ...gstSummary(lines) };
  }

  /** Cross-branch snapshot for the whole restaurant. */
  async branchOverview(restaurantId: string, from: string, to: string) {
    const range = zonedRange(
      from,
      to,
      await this.time.tzForRestaurant(restaurantId),
    );
    const branches = await this.prisma.branch.findMany({
      where: { restaurantId, isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return Promise.all(
      branches.map(async (b) => {
        const [sales, open, ingredients] = await Promise.all([
          this.prisma.order.aggregate({
            where: {
              branchId: b.id,
              status: 'PAID',
              billedAt: range,
            },
            _sum: { totalAmount: true },
            _count: { _all: true },
          }),
          this.prisma.order.count({
            where: { branchId: b.id, status: 'OPEN' },
          }),
          this.prisma.ingredient.findMany({
            where: { branchId: b.id },
            select: {
              currentStock: true,
              reorderLevel: true,
              costPerUnit: true,
            },
          }),
        ]);
        return {
          branchId: b.id,
          name: b.name,
          orders: sales._count._all,
          sales: round2(Number(sales._sum.totalAmount ?? 0)),
          openOrders: open,
          lowStockItems: ingredients.filter(
            (i) =>
              Number(i.reorderLevel) > 0 &&
              Number(i.currentStock) <= Number(i.reorderLevel),
          ).length,
          inventoryValue: round2(
            ingredients.reduce(
              (s, i) => s + Number(i.currentStock) * Number(i.costPerUnit),
              0,
            ),
          ),
        };
      }),
    );
  }
}
