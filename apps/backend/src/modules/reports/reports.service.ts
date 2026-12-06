import { Prisma } from '@prisma/client';
import { round2 } from '../../common/money';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { permissionSatisfied } from '@tellerklar-restaurant/types';
import { BranchTimeService } from '../../common/services/branch-time.service';
import { localDate, localMinuteAndDay, zonedRange } from '../../common/time';
import { PrismaService } from '../../prisma/prisma.service';
import { AccountingService } from '../accounting/accounting.service';
import type { CsvValue } from './csv';

export interface ReportResult {
  key: string;
  title: string;
  columns: string[];
  rows: CsvValue[][];
  /** Grand-total line shown under the table and added to every export. */
  totals?: CsvValue[];
  /** Order id for each row, when a row is one bill (lets the UI open it). */
  rowOrderIds?: string[];
}

export const REPORT_CATALOG = [
  { key: 'sales-daily', title: 'Daily sales', group: 'Sales' },
  { key: 'invoices', title: 'All bills (day book)', group: 'Sales' },
  { key: 'sales-by-item', title: 'Sales by item', group: 'Sales' },
  { key: 'sales-by-category', title: 'Sales by category', group: 'Sales' },
  { key: 'popular-items', title: 'Popular items', group: 'Sales' },
  { key: 'slow-movers', title: 'Slow movers', group: 'Sales' },
  { key: 'payment-methods', title: 'Payment methods', group: 'Sales' },
  { key: 'discounts', title: 'Discounts & coupons', group: 'Sales' },
  { key: 'tax', title: 'Tax (GST) summary', group: 'Tax' },
  { key: 'peak-hours', title: 'Peak hours', group: 'Analytics' },
  { key: 'food-cost', title: 'Food cost & margins', group: 'Analytics' },
  { key: 'customers', title: 'Top customers', group: 'Customers' },
  { key: 'retention', title: 'New vs returning customers', group: 'Customers' },
  { key: 'staff-sales', title: 'Staff sales', group: 'Staff' },
  { key: 'table-turnover', title: 'Table turnover', group: 'Operations' },
  { key: 'reservations', title: 'Reservations', group: 'Operations' },
  { key: 'delivery', title: 'Deliveries', group: 'Operations' },
  { key: 'waste', title: 'Waste', group: 'Inventory' },
  {
    key: 'inventory-valuation',
    title: 'Inventory valuation',
    group: 'Inventory',
  },
  {
    key: 'production-variance',
    title: 'Production variance (expected vs actual)',
    group: 'Inventory',
  },
  {
    key: 'sales-variance',
    title: 'Sales vs actual ingredient usage',
    group: 'Inventory',
  },
] as const;

// Reports that expose revenue / sales totals. They need the dedicated
// dashboard.sales.view permission on top of reports.access, so granting
// reports.access (e.g. to an inventory manager) never leaks sales figures.
export const SALES_REPORT_KEYS: ReadonlySet<string> = new Set([
  'sales-daily',
  'invoices',
  'sales-by-item',
  'sales-by-category',
  'popular-items',
  'slow-movers',
  'payment-methods',
  'discounts',
  'tax',
  'peak-hours',
  'food-cost',
  'customers',
  'retention',
  'staff-sales',
  // Sales-derived ingredient usage: revenue-adjacent, needs the sales view.
  'sales-variance',
]);

function reportPermission(key: string): string | undefined {
  if (key === 'production-variance') return 'production.report';
  if (SALES_REPORT_KEYS.has(key)) return 'dashboard.sales.view';
}

export function canViewReport(
  permissions: readonly string[],
  key: string,
): boolean {
  const permission = reportPermission(key);
  return !permission || permissionSatisfied(permissions, permission);
}

export function assertCanViewReport(
  permissions: readonly string[],
  key: string,
): void {
  if (!canViewReport(permissions, key)) {
    throw new ForbiddenException(
      `Missing permission: ${reportPermission(key)}`,
    );
  }
}

/** The day book lists at most this many bills at once; narrow the dates to see more. */
export const INVOICE_ROW_CAP = 5000;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly time: BranchTimeService,
    private readonly accounting: AccountingService,
  ) {}

  /**
   * One bill, read-only, for people who may view sales reports but cannot take orders (an accountant opening a
   * line of the day book). Branch-scoped: a bill of another branch is "not found".
   */
  async bill(branchId: string, orderId: string) {
    const o = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      include: {
        items: true,
        payments: { orderBy: { createdAt: 'asc' } },
        refunds: { orderBy: { createdAt: 'asc' } },
        customer: { select: { name: true, phone: true } },
        table: { select: { number: true, name: true } },
        createdBy: { select: { name: true } },
      },
    });
    if (!o) throw new NotFoundException('Bill not found');
    return o;
  }

  catalog(permissions: readonly string[]) {
    return REPORT_CATALOG.filter((r) => canViewReport(permissions, r.key));
  }

  /**
   * Per-day sales. Grouped in PostgreSQL so the work is one row per day, not one row per order: a busy branch over
   * a five-year range used to pull hundreds of thousands of orders into Node and sum them on the event loop.
   * Every zone conversion is explicit: "billedAt" is a zone-less UTC timestamp, so neither the comparison nor the
   * day bucketing may depend on the PostgreSQL session time zone (host-local on a deb or Windows install).
   * Falls back to the in-process path if PostgreSQL rejects the zone name (Intl accepts a few spellings it does not).
   */
  private async salesDailyRows(
    branchId: string,
    range: { gte: Date; lt: Date },
    tz: string,
  ): Promise<CsvValue[][]> {
    try {
      const rows = await this.prisma.$queryRaw<
        {
          d: string;
          n: number;
          sales: Prisma.Decimal;
          tax: Prisma.Decimal;
          disc: Prisma.Decimal;
          tips: Prisma.Decimal;
        }[]
      >`
        SELECT to_char((("billedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})::date, 'YYYY-MM-DD') AS d,
               count(*)::int AS n,
               sum("totalAmount" - "tipAmount") AS sales,
               sum("taxAmount") AS tax,
               sum("discountAmount") AS disc,
               sum("tipAmount") AS tips
        FROM orders
        WHERE "branchId" = ${branchId} AND status = 'PAID'
          AND "billedAt" >= (${range.gte}::timestamptz AT TIME ZONE 'UTC')
          AND "billedAt" < (${range.lt}::timestamptz AT TIME ZONE 'UTC')
        GROUP BY 1
        ORDER BY 1
      `;
      return rows.map((r) => [
        r.d,
        Number(r.n),
        round2(Number(r.sales)),
        round2(Number(r.tax)),
        round2(Number(r.disc)),
        round2(Number(r.tips)),
      ]);
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError)) throw e;
      return this.salesDailyRowsInProcess(branchId, range, tz);
    }
  }

  private async salesDailyRowsInProcess(
    branchId: string,
    range: { gte: Date; lt: Date },
    tz: string,
  ): Promise<CsvValue[][]> {
    const orders = await this.prisma.order.findMany({
      where: { branchId, status: 'PAID', billedAt: range },
      select: {
        billedAt: true,
        totalAmount: true,
        tipAmount: true,
        taxAmount: true,
        discountAmount: true,
      },
    });
    const byDay = new Map<
      string,
      { n: number; sales: number; tax: number; disc: number; tips: number }
    >();
    for (const o of orders) {
      const d = localDate(o.billedAt!, tz);
      const row = byDay.get(d) ?? { n: 0, sales: 0, tax: 0, disc: 0, tips: 0 };
      row.n++;
      row.sales += Number(o.totalAmount) - Number(o.tipAmount);
      row.tax += Number(o.taxAmount);
      row.disc += Number(o.discountAmount);
      row.tips += Number(o.tipAmount);
      byDay.set(d, row);
    }
    return [...byDay.entries()]
      .sort()
      .map(([d, r]) => [
        d,
        r.n,
        round2(r.sales),
        round2(r.tax),
        round2(r.disc),
        round2(r.tips),
      ]);
  }

  async run(
    key: string,
    branchId: string,
    from: string,
    to: string,
  ): Promise<ReportResult> {
    const entry = REPORT_CATALOG.find((r) => r.key === key);
    if (!entry) throw new BadRequestException(`Unknown report "${key}"`);
    for (const d of [from, to]) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d)))
        throw new BadRequestException('from and to must be YYYY-MM-DD');
    }
    if (to < from)
      throw new BadRequestException('"to" cannot be before "from"');
    // Five years back covers every old invoice; the heavy per-bill report below is capped by rows instead.
    if (Date.parse(to) - Date.parse(from) > 1830 * 86_400_000)
      throw new BadRequestException('Choose a range of at most five years');

    const tz = await this.time.tzForBranch(branchId);
    const range = zonedRange(from, to, tz);
    const base = { key, title: entry.title };
    const out = (
      columns: string[],
      rows: CsvValue[][],
      totals?: CsvValue[],
    ): ReportResult => ({
      ...base,
      columns,
      rows,
      ...(totals ? { totals } : {}),
    });
    const sumCol = (rows: CsvValue[][], i: number) =>
      round2(rows.reduce((a, r) => a + Number(r[i] ?? 0), 0));

    switch (key) {
      case 'sales-daily': {
        const dailyRows = await this.salesDailyRows(branchId, range, tz);
        return out(
          [
            'Date',
            'Orders',
            'Sales (excl. tips)',
            'Tax included',
            'Discounts',
            'Tips',
          ],
          dailyRows,
          [
            'Total',
            dailyRows.reduce((a, r) => a + Number(r[1]), 0),
            sumCol(dailyRows, 2),
            sumCol(dailyRows, 3),
            sumCol(dailyRows, 4),
            sumCol(dailyRows, 5),
          ],
        );
      }

      case 'invoices': {
        const orders = await this.prisma.order.findMany({
          where: { branchId, status: 'PAID', billedAt: range },
          select: {
            id: true,
            orderNumber: true,
            type: true,
            billedAt: true,
            subtotal: true,
            discountAmount: true,
            taxAmount: true,
            tipAmount: true,
            deliveryFee: true,
            totalAmount: true,
            guestName: true,
            customer: { select: { name: true } },
            table: { select: { number: true, name: true } },
            createdBy: { select: { name: true } },
            payments: { select: { method: true } },
            refunds: { select: { amount: true } },
          },
          orderBy: { billedAt: 'asc' },
          take: INVOICE_ROW_CAP + 1,
        });
        const truncated = orders.length > INVOICE_ROW_CAP;
        if (truncated) orders.pop();
        const rows: CsvValue[][] = orders.map((o) => {
          const { minute } = localMinuteAndDay(o.billedAt!, tz);
          const refunded = o.refunds.reduce((a, r) => a + Number(r.amount), 0);
          return [
            localDate(o.billedAt!, tz),
            `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`,
            o.orderNumber,
            o.type.replace('_', ' ').toLowerCase(),
            o.guestName ?? o.customer?.name ?? 'Walk-in',
            o.table ? `T${o.table.number}` : '',
            [...new Set(o.payments.map((p) => p.method))].join(' + '),
            round2(Number(o.discountAmount)),
            round2(Number(o.taxAmount)),
            round2(Number(o.tipAmount)),
            round2(Number(o.totalAmount)),
            round2(refunded),
            o.createdBy?.name ?? '',
          ];
        });
        return {
          ...out(
            [
              'Date',
              'Time',
              'Bill no.',
              'Type',
              'Customer',
              'Table',
              'Paid by',
              'Discount',
              'Tax included',
              'Tips',
              'Total',
              'Refunded',
              'Billed by',
            ],
            rows,
            [
              'Total',
              '',
              `${rows.length} bills${truncated ? ` (first ${INVOICE_ROW_CAP} only - narrow the dates)` : ''}`,
              '',
              '',
              '',
              '',
              sumCol(rows, 7),
              sumCol(rows, 8),
              sumCol(rows, 9),
              sumCol(rows, 10),
              sumCol(rows, 11),
              '',
            ],
          ),
          rowOrderIds: orders.map((o) => o.id),
        };
      }

      case 'sales-by-item':
      case 'popular-items':
      case 'slow-movers': {
        const [items, menu] = await Promise.all([
          this.prisma.orderItem.groupBy({
            by: ['menuItemId', 'nameSnapshot'],
            where: {
              order: { branchId, status: 'PAID', billedAt: range },
              status: { not: 'CANCELLED' },
            },
            _sum: { quantity: true, lineTotal: true },
          }),
          this.prisma.menuItem.findMany({
            where: { branchId, isActive: true },
            select: { id: true, name: true },
          }),
        ]);
        const sold = new Map(items.map((i) => [i.menuItemId, i]));
        let rows: { name: string; qty: number; revenue: number }[] = items.map(
          (i) => ({
            name: i.nameSnapshot,
            qty: i._sum.quantity ?? 0,
            revenue: round2(Number(i._sum.lineTotal ?? 0)),
          }),
        );
        if (key === 'slow-movers') {
          rows = menu.map((m) => ({
            name: m.name,
            qty: sold.get(m.id)?._sum.quantity ?? 0,
            revenue: round2(Number(sold.get(m.id)?._sum.lineTotal ?? 0)),
          }));
          rows.sort((a, b) => a.qty - b.qty || a.name.localeCompare(b.name));
        } else {
          rows.sort((a, b) =>
            key === 'sales-by-item' ? b.revenue - a.revenue : b.qty - a.qty,
          );
        }
        if (key !== 'sales-by-item') rows = rows.slice(0, 25);
        return out(
          ['Item', 'Quantity', 'Revenue'],
          rows.map((r) => [r.name, r.qty, r.revenue]),
        );
      }

      case 'sales-by-category': {
        const lines = await this.prisma.orderItem.findMany({
          where: {
            order: { branchId, status: 'PAID', billedAt: range },
            status: { not: 'CANCELLED' },
          },
          select: {
            quantity: true,
            lineTotal: true,
            menuItem: { select: { category: { select: { name: true } } } },
          },
        });
        const by = new Map<string, { qty: number; revenue: number }>();
        for (const l of lines) {
          const name = l.menuItem.category.name;
          const r = by.get(name) ?? { qty: 0, revenue: 0 };
          r.qty += l.quantity;
          r.revenue += Number(l.lineTotal);
          by.set(name, r);
        }
        return out(
          ['Category', 'Quantity', 'Revenue'],
          [...by.entries()]
            .sort((a, b) => b[1].revenue - a[1].revenue)
            .map(([n, r]) => [n, r.qty, round2(r.revenue)]),
        );
      }

      case 'payment-methods': {
        const g = await this.prisma.payment.groupBy({
          by: ['method'],
          where: { createdAt: range, order: { branchId, status: 'PAID' } },
          _count: { _all: true },
          _sum: { amount: true },
        });
        const pmRows = g.map((r) => [
          r.method,
          r._count._all,
          round2(Number(r._sum.amount ?? 0)),
        ]);
        return out(['Method', 'Payments', 'Amount'], pmRows, [
          'Total',
          pmRows.reduce((a, r) => a + Number(r[1]), 0),
          sumCol(pmRows, 2),
        ]);
      }

      case 'discounts': {
        const orders = await this.prisma.order.findMany({
          where: {
            branchId,
            status: 'PAID',
            billedAt: range,
            discountAmount: { gt: 0 },
          },
          select: {
            orderNumber: true,
            billedAt: true,
            discountAmount: true,
            couponCode: true,
            promotionName: true,
          },
          orderBy: { billedAt: 'asc' },
        });
        return out(
          ['Order', 'Date', 'Discount', 'Coupon', 'Happy hour'],
          orders.map((o) => [
            o.orderNumber,
            localDate(o.billedAt!, tz),
            round2(Number(o.discountAmount)),
            o.couponCode,
            o.promotionName,
          ]),
        );
      }

      case 'tax': {
        const g = await this.accounting.gstReport(branchId, from, to);
        return out(
          ['Rate %', 'Taxable value', 'Tax', 'Total'],
          [
            ...g.rows.map((r) => [
              r.ratePercent,
              r.taxableValue,
              r.tax,
              r.total,
            ]),
            [
              'Total',
              g.totalTaxable,
              g.totalTax,
              round2(g.totalTaxable + g.totalTax),
            ],
          ],
        );
      }

      case 'peak-hours': {
        const orders = await this.prisma.order.findMany({
          where: { branchId, status: 'PAID', billedAt: range },
          select: { billedAt: true, totalAmount: true },
        });
        const cell = new Map<string, { n: number; sales: number }>();
        for (const o of orders) {
          // The range is filtered on billedAt; bucket on the same field so
          // cross-midnight orders land in the day the report is asking about.
          const { day, minute } = localMinuteAndDay(o.billedAt!, tz);
          const k = `${day}-${Math.floor(minute / 60)}`;
          const c = cell.get(k) ?? { n: 0, sales: 0 };
          c.n++;
          c.sales += Number(o.totalAmount);
          cell.set(k, c);
        }
        const rows = [...cell.entries()]
          .map(([k, c]) => {
            const [d, h] = k.split('-').map(Number);
            return { d, h, ...c };
          })
          .sort((a, b) => b.n - a.n || a.d - b.d || a.h - b.h);
        return out(
          ['Day', 'Hour', 'Orders', 'Sales'],
          rows.map((r) => [
            DAYS[r.d],
            `${String(r.h).padStart(2, '0')}:00`,
            r.n,
            round2(r.sales),
          ]),
        );
      }

      case 'food-cost': {
        const [items, sold] = await Promise.all([
          this.prisma.menuItem.findMany({
            where: { branchId, isActive: true },
            select: {
              id: true,
              name: true,
              price: true,
              recipeLines: {
                select: {
                  quantity: true,
                  ingredient: { select: { costPerUnit: true } },
                },
              },
            },
          }),
          this.prisma.orderItem.groupBy({
            by: ['menuItemId'],
            where: {
              order: { branchId, status: 'PAID', billedAt: range },
              status: { not: 'CANCELLED' },
            },
            _sum: { quantity: true },
          }),
        ]);
        const qty = new Map(
          sold.map((s) => [s.menuItemId, s._sum.quantity ?? 0]),
        );
        const rows = items
          .filter((i) => i.recipeLines.length > 0)
          .map((i) => {
            const cost = i.recipeLines.reduce(
              (s, r) =>
                s + Number(r.quantity) * Number(r.ingredient.costPerUnit),
              0,
            );
            const price = Number(i.price);
            const units = qty.get(i.id) ?? 0;
            return [
              i.name,
              round2(price),
              round2(cost),
              round2(price - cost),
              price > 0 ? round2(((price - cost) / price) * 100) : 0,
              units,
              round2((price - cost) * units),
            ];
          })
          .sort((a, b) => Number(b[6]) - Number(a[6]));
        return out(
          [
            'Item',
            'Price',
            'Recipe cost',
            'Margin',
            'Margin %',
            'Units sold',
            'Total margin',
          ],
          rows,
        );
      }

      case 'customers': {
        const g = await this.prisma.order.groupBy({
          by: ['customerId'],
          where: {
            branchId,
            status: 'PAID',
            billedAt: range,
            customerId: { not: null },
          },
          _count: { _all: true },
          _sum: { totalAmount: true },
          orderBy: { _sum: { totalAmount: 'desc' } },
          take: 50,
        });
        const people = await this.prisma.customer.findMany({
          where: { id: { in: g.map((r) => r.customerId!) } },
          select: { id: true, name: true, phone: true, loyaltyPoints: true },
        });
        const byId = new Map(people.map((p) => [p.id, p]));
        return out(
          ['Customer', 'Phone', 'Orders', 'Spend', 'Loyalty points'],
          g.map((r) => {
            const p = byId.get(r.customerId!);
            return [
              p?.name ?? '(no name)',
              p?.phone,
              r._count._all,
              round2(Number(r._sum.totalAmount ?? 0)),
              p?.loyaltyPoints ?? 0,
            ];
          }),
        );
      }

      case 'retention': {
        const inRange = await this.prisma.order.findMany({
          where: {
            branchId,
            status: 'PAID',
            billedAt: range,
            customerId: { not: null },
          },
          select: { customerId: true, billedAt: true },
        });
        const ids = [...new Set(inRange.map((o) => o.customerId!))];
        const earlier = await this.prisma.order.findMany({
          where: {
            branchId,
            status: 'PAID',
            billedAt: { lt: range.gte },
            customerId: { in: ids },
          },
          select: { customerId: true },
          distinct: ['customerId'],
        });
        const returning = new Set(earlier.map((o) => o.customerId!));
        const byMonth = new Map<string, { n: Set<string>; r: Set<string> }>();
        for (const o of inRange) {
          const m = localDate(o.billedAt!, tz).slice(0, 7);
          const row = byMonth.get(m) ?? {
            n: new Set<string>(),
            r: new Set<string>(),
          };
          (returning.has(o.customerId!) ? row.r : row.n).add(o.customerId!);
          byMonth.set(m, row);
        }
        return out(
          ['Month', 'New customers', 'Returning customers', 'Returning %'],
          [...byMonth.entries()].sort().map(([m, r]) => {
            const total = r.n.size + r.r.size;
            return [
              m,
              r.n.size,
              r.r.size,
              total ? round2((r.r.size / total) * 100) : 0,
            ];
          }),
        );
      }

      case 'staff-sales': {
        const g = await this.prisma.order.groupBy({
          by: ['createdById'],
          where: { branchId, status: 'PAID', billedAt: range },
          _count: { _all: true },
          _sum: { totalAmount: true, tipAmount: true },
        });
        const users = await this.prisma.user.findMany({
          where: { id: { in: g.map((r) => r.createdById) } },
          select: { id: true, name: true },
        });
        const names = new Map(users.map((u) => [u.id, u.name]));
        return out(
          ['Staff', 'Orders', 'Sales', 'Tips'],
          g
            .sort(
              (a, b) =>
                Number(b._sum.totalAmount ?? 0) -
                Number(a._sum.totalAmount ?? 0),
            )
            .map((r) => [
              names.get(r.createdById) ?? 'Unknown',
              r._count._all,
              round2(Number(r._sum.totalAmount ?? 0)),
              round2(Number(r._sum.tipAmount ?? 0)),
            ]),
        );
      }

      case 'table-turnover': {
        const orders = await this.prisma.order.findMany({
          where: {
            branchId,
            status: 'PAID',
            billedAt: range,
            tableId: { not: null },
          },
          select: {
            createdAt: true,
            billedAt: true,
            table: { select: { number: true, name: true } },
          },
        });
        const by = new Map<string, { n: number; mins: number }>();
        for (const o of orders) {
          const name = o.table?.name ?? `Table ${o.table?.number}`;
          const r = by.get(name) ?? { n: 0, mins: 0 };
          r.n++;
          r.mins += (o.billedAt!.getTime() - o.createdAt.getTime()) / 60_000;
          by.set(name, r);
        }
        return out(
          ['Table', 'Orders', 'Avg minutes per order'],
          [...by.entries()]
            .sort((a, b) => b[1].n - a[1].n)
            .map(([n, r]) => [n, r.n, round2(r.mins / r.n)]),
        );
      }

      case 'reservations': {
        const g = await this.prisma.reservation.groupBy({
          by: ['status'],
          where: { branchId, reservedAt: range },
          _count: { _all: true },
          _sum: { guestCount: true },
        });
        return out(
          ['Status', 'Reservations', 'Guests'],
          g.map((r) => [r.status, r._count._all, r._sum.guestCount ?? 0]),
        );
      }

      case 'delivery': {
        const orders = await this.prisma.order.findMany({
          where: {
            branchId,
            type: 'DELIVERY',
            createdAt: range,
            deliveryStatus: { not: null },
          },
          select: {
            deliveryStatus: true,
            deliveryFee: true,
            createdAt: true,
            deliveredAt: true,
          },
        });
        const by = new Map<
          string,
          { n: number; fee: number; mins: number; timed: number }
        >();
        for (const o of orders) {
          const k = o.deliveryStatus!;
          const r = by.get(k) ?? { n: 0, fee: 0, mins: 0, timed: 0 };
          r.n++;
          r.fee += Number(o.deliveryFee);
          if (o.deliveredAt) {
            r.mins +=
              (o.deliveredAt.getTime() - o.createdAt.getTime()) / 60_000;
            r.timed++;
          }
          by.set(k, r);
        }
        return out(
          ['Status', 'Orders', 'Delivery fees', 'Avg minutes to deliver'],
          [...by.entries()].map(([k, r]) => [
            k,
            r.n,
            round2(r.fee),
            r.timed ? round2(r.mins / r.timed) : null,
          ]),
        );
      }

      case 'waste': {
        const logs = await this.prisma.wasteLog.findMany({
          where: { branchId, createdAt: range },
          select: { reason: true, quantity: true, unitCostAtWaste: true },
        });
        const by = new Map<string, { n: number; cost: number }>();
        for (const l of logs) {
          const r = by.get(l.reason) ?? { n: 0, cost: 0 };
          r.n++;
          r.cost += Number(l.quantity) * Number(l.unitCostAtWaste);
          by.set(l.reason, r);
        }
        return out(
          ['Reason', 'Entries', 'Cost'],
          [...by.entries()]
            .sort((a, b) => b[1].cost - a[1].cost)
            .map(([k, r]) => [k, r.n, round2(r.cost)]),
        );
      }

      case 'production-variance': {
        // Aggregate the complete range in PostgreSQL. Limiting source vouchers
        // would silently turn a period report into a partial total.
        const groups = await this.prisma.productionLine.groupBy({
          by: ['ingredientId'],
          where: {
            role: 'INPUT',
            entry: { branchId, status: 'POSTED', producedAt: range },
          },
          _sum: { expectedQuantity: true, quantity: true },
          _count: { _all: true, expectedQuantity: true },
        });
        const ingredients = await this.prisma.ingredient.findMany({
          where: { branchId, id: { in: groups.map((g) => g.ingredientId) } },
          select: { id: true, name: true, unit: true },
        });
        const byId = new Map(ingredients.map((i) => [i.id, i]));
        const rows = groups.map((g) => {
          const ingredient = byId.get(g.ingredientId)!;
          // A voucher contains at most one input line per ingredient. Count
          // recorded expectations (including zero), not just their SQL sum.
          const missing = g._count._all - g._count.expectedQuantity;
          const actual = g._sum.quantity ?? new Prisma.Decimal(0);
          const expected = missing === 0 ? g._sum.expectedQuantity : null;
          const variance = expected === null ? null : actual.minus(expected);
          return [
            ingredient.name,
            ingredient.unit,
            expected?.toDecimalPlaces(3).toNumber() ?? null,
            actual.toDecimalPlaces(3).toNumber(),
            variance?.toDecimalPlaces(3).toNumber() ?? null,
            expected?.gt(0)
              ? variance!.div(expected).mul(100).toDecimalPlaces(2).toNumber()
              : null,
            g._count._all,
            missing,
          ];
        });
        rows.sort((a, b) => {
          // Known variances first, largest absolute quantity first; stable
          // ingredient names break ties. Unknown is never a numeric zero.
          if (a[4] === null && b[4] !== null) return 1;
          if (b[4] === null && a[4] !== null) return -1;
          return (
            Math.abs(Number(b[4])) - Math.abs(Number(a[4])) ||
            String(a[0]).localeCompare(String(b[0]))
          );
        });
        // There is no meaningful grand total across ingredients/stock units.
        return out(
          [
            'Ingredient',
            'Unit',
            'Expected qty',
            'Actual qty',
            'Variance',
            'Variance %',
            'Vouchers',
            'Vouchers without expected qty',
          ],
          rows,
        );
      }

      case 'sales-variance': {
        // Theoretical ingredient usage implied by paid sales vs what the stock
        // ledger actually consumed, per ingredient over the date range.
        // Theoretical uses the recipe version snapshotted on each OrderItem at
        // sale time (recipeVersion), so a later recipe edit never rewrites
        // history; lines whose snapped version no longer matches the active
        // recipe are excluded rather than silently producing wrong numbers.
        const [orderItems, stockMovements, ingredients] = await Promise.all([
          this.prisma.orderItem.findMany({
            where: {
              order: { branchId, status: 'PAID', billedAt: range },
              status: { not: 'CANCELLED' },
              recipeVersion: { not: null },
            },
            select: {
              id: true,
              quantity: true,
              portionRatio: true,
              recipeVersion: true,
              menuItem: { select: { stockIngredientId: true } },
            },
          }),
          // Aggregate in PostgreSQL: only raw material used by production
          // counts as actual usage, and a busy branch has many movements.
          this.prisma.stockMovement.groupBy({
            by: ['ingredientId'],
            where: { branchId, createdAt: range, type: 'PRODUCTION_USE' },
            _sum: { quantity: true },
          }),
          this.prisma.ingredient.findMany({
            where: { branchId },
            select: { id: true, name: true, unit: true },
          }),
        ]);
        const ingById = new Map(
          ingredients.map((i) => [i.id, { name: i.name, unit: i.unit }]),
        );

        // One findMany for every stock ingredient on the sold lines (the same
        // batching the order path uses); highest active version first wins.
        const stockIngIds = [
          ...new Set(
            orderItems
              .map((oi) => oi.menuItem.stockIngredientId)
              .filter((id): id is string => id != null),
          ),
        ];
        const recipes = stockIngIds.length
          ? await this.prisma.productRecipe.findMany({
              where: {
                branchId,
                outputIngredientId: { in: stockIngIds },
                isActive: true,
              },
              include: {
                lines: {
                  include: {
                    ingredient: {
                      select: { id: true, name: true, unit: true },
                    },
                  },
                  orderBy: { id: 'asc' },
                },
              },
              orderBy: [{ outputIngredientId: 'asc' }, { version: 'desc' }],
            })
          : [];
        const recipeByStockIng = new Map<string, (typeof recipes)[number]>();
        for (const r of recipes) {
          if (!recipeByStockIng.has(r.outputIngredientId)) {
            recipeByStockIng.set(r.outputIngredientId, r);
          }
        }

        // Theoretical: Σ(OrderItem.quantity × portionRatio × recipeLine.quantity)
        // grouped by ingredient, at the recipe version snapped at sale time.
        const theoreticalByIng = new Map<
          string,
          {
            theoretical: number;
            lineCount: number;
          }
        >();
        for (const oi of orderItems) {
          const stockIngId = oi.menuItem.stockIngredientId;
          if (!stockIngId) continue;
          const recipe = recipeByStockIng.get(stockIngId);
          if (!recipe || recipe.version !== oi.recipeVersion) continue;
          // Recipe lines are per `baseOutputQty` of the finished item.
          const base = Number(recipe.baseOutputQty);
          if (!(base > 0)) continue;
          const qty = (Number(oi.quantity) * Number(oi.portionRatio)) / base;
          for (const line of recipe.lines) {
            const key = line.ingredientId;
            const existing = theoreticalByIng.get(key) ?? {
              theoretical: 0,
              lineCount: 0,
            };
            existing.theoretical += qty * Number(line.quantity);
            existing.lineCount++;
            theoreticalByIng.set(key, existing);
          }
        }

        // Actual: raw material used up by production entries (net of reversals).
        const actualByIng = new Map<string, { quantity: number }>();
        for (const m of stockMovements) {
          actualByIng.set(m.ingredientId, {
            quantity: Math.abs(Number(m._sum.quantity ?? 0)),
          });
        }

        // Union of ingredients with either theoretical or actual usage.
        const allKeys = new Set([
          ...theoreticalByIng.keys(),
          ...actualByIng.keys(),
        ]);
        const rows = [...allKeys].map((key) => {
          const t = theoreticalByIng.get(key);
          const a = actualByIng.get(key);
          const info = ingById.get(key) ?? { name: key, unit: '' };
          const theoretical = t?.theoretical ?? 0;
          const actual = a?.quantity ?? 0;
          const variance = actual - theoretical;
          return [
            info.name,
            info.unit,
            round2(theoretical),
            round2(actual),
            round2(variance),
            theoretical > 0 ? round2((variance / theoretical) * 100) : 0,
            t?.lineCount ?? 0,
          ];
        });
        rows.sort((a, b) => Math.abs(Number(b[4])) - Math.abs(Number(a[4])));

        return out(
          [
            'Ingredient',
            'Unit',
            'Theoretical (from sales)',
            'Actual (stock ledger)',
            'Variance',
            'Variance %',
            'Order lines',
          ],
          rows,
        );
      }

      default: {
        // inventory-valuation (a point-in-time report; the range is ignored)
        const ing = await this.prisma.ingredient.findMany({
          where: { branchId },
          select: {
            name: true,
            unit: true,
            currentStock: true,
            costPerUnit: true,
          },
          orderBy: { name: 'asc' },
        });
        const rows = ing.map((i) => [
          i.name,
          i.unit,
          Number(i.currentStock),
          round2(Number(i.costPerUnit)),
          round2(Number(i.currentStock) * Number(i.costPerUnit)),
        ]);
        return out(
          ['Ingredient', 'Unit', 'In stock', 'Cost per unit', 'Value'],
          [
            ...rows,
            [
              'Total',
              '',
              '',
              '',
              round2(rows.reduce((s, r) => s + Number(r[4]), 0)),
            ],
          ],
        );
      }
    }
  }
}
