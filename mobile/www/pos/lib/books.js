// The restaurant's books on this phone: refunds, expenses, the cash drawer and
// exports. Pure functions (no page, no database) so they are unit tested.
import { formatMoney } from './money.js';
import { effectiveUnit, round2 } from './bill.js';
import { dayOf, today, localMinute } from './calendar.js';
export { dayOf, today, daysAgo } from './calendar.js';

// ------------------------------------------------------------------ refunds ---

/** Quantity of each sale line that can still be refunded. */
export function refundableLines(sale, refunds) {
  const left = sale.items.map((i) => i.quantity);
  for (const r of refunds.filter((x) => x.saleId === sale.id))
    for (const l of r.lines) if (left[l.index] != null) left[l.index] -= l.qty;
  return sale.items.map((item, index) => ({ index, item, left: Math.max(0, left[index]) }));
}

export const refundedTotal = (sale, refunds) => round2(refunds.filter((r) => r.saleId === sale.id).reduce((n, r) => n + r.amount, 0));

/**
 * What one unit of each line is worth of the money actually paid: the sale
 * total is shared across the lines by their (tax-inclusive) price, so a bill
 * with a discount refunds the discounted amount, never more than was paid.
 */
function unitValues(sale) {
  const mode = sale.taxMode || 'INCLUSIVE';
  const weights = sale.items.map((i) => effectiveUnit(i.price, i.taxRate, mode) * i.quantity);
  const sum = weights.reduce((a, b) => a + b, 0);
  return sale.items.map((i, k) => (sum > 0 ? (sale.bill.total * weights[k]) / sum / i.quantity : 0));
}

/**
 * Build a refund. `picks` is [{ index, qty }] of sale lines. The last refund
 * of a sale takes exactly what is left of what was paid, so rounding never
 * leaves a few paise stranded or refunds more than the customer paid.
 */
export function buildRefund({ id, sale, refunds, picks, method = 'CASH', reason = '', now = new Date() }) {
  const avail = refundableLines(sale, refunds);
  const unit = unitValues(sale);
  const lines = [];
  let amount = 0;
  for (const p of picks) {
    const qty = Number(p.qty) || 0;
    if (qty <= 0) continue;
    const a = avail[p.index];
    if (!a) throw new Error('That dish is not on this sale.');
    if (qty > a.left) throw new Error(`Only ${a.left} of ${a.item.name} can still be refunded.`);
    lines.push({ index: p.index, name: a.item.name, qty, price: a.item.price });
    amount += unit[p.index] * qty;
  }
  if (!lines.length) throw new Error('Choose at least one dish to refund.');
  amount = round2(amount);
  const remaining = round2(sale.bill.total - refundedTotal(sale, refunds));
  const takesEverything = refundableLines(sale, [...refunds, { saleId: sale.id, lines }]).every((l) => l.left === 0);
  if (takesEverything) amount = remaining;
  amount = Math.min(amount, remaining);
  if (!(amount > 0)) throw new Error('Nothing is left to refund on this sale.');
  const tax = sale.bill.total > 0 ? round2((sale.bill.tax * amount) / sale.bill.total) : 0;
  return { id, saleId: sale.id, localNumber: sale.localNumber, at: now.toISOString(), lines, amount, tax, method, reason: String(reason || '').trim().slice(0, 200) };
}

// --------------------------------------------------------- pay later (dues) ---
// A sale can be left (partly) unpaid for a known customer. Money taken later is a collection on that sale.

export const paidOf = (sale) => round2(sale.payments.reduce((n, p) => n + p.amount, 0) + (sale.collections || []).reduce((n, c) => n + c.amount, 0));

/** What the customer still owes on this sale. */
export const dueOf = (sale) => (sale.payLater ? round2(Math.max(sale.bill.total - paidOf(sale), 0)) : 0);

/** Sales with money still owed, oldest first. */
export const dueSales = (sales) => sales.filter((s) => dueOf(s) > 0 && s.status !== 'dismissed').sort((a, b) => (a.soldAt < b.soldAt ? -1 : 1));

/** Money owed, split by how long ago the sale was (the "sale aging" view). */
export function agingBuckets(sales, now = new Date(), timeZone) {
  const out = { total: 0, today: 0, d1_30: 0, d31_60: 0, over60: 0 };
  const businessDay = timeZone ? Date.parse(today(now, timeZone)) : null;
  for (const s of dueSales(sales)) {
    const d = dueOf(s);
    const elapsed = businessDay === null ? now.getTime() - Date.parse(s.soldAt) : businessDay - Date.parse(dayOf(s.soldAt, timeZone));
    const days = Math.floor(elapsed / 86400000);
    out.total += d;
    if (days < 1) out.today += d;
    else if (days <= 30) out.d1_30 += d;
    else if (days <= 60) out.d31_60 += d;
    else out.over60 += d;
  }
  for (const k of Object.keys(out)) out[k] = round2(out[k]);
  return out;
}

/** Money taken later on a due sale. Cash above what is owed is change, like at the till. */
export function buildCollection({ id, sale, method = 'CASH', amount, reference = '', now = new Date(), currency = sale.currency, locale }) {
  const due = dueOf(sale);
  if (!(due > 0)) throw new Error('Nothing is owed on this bill.');
  const given = round2(Number(amount));
  if (!Number.isFinite(given) || given <= 0) throw new Error('Enter the amount received, for example 200.');
  if (given > due && method !== 'CASH') throw new Error(`Only ${formatMoney(due, currency, locale)} is owed. Only cash can be more (the rest is change).`);
  const applied = round2(Math.min(given, due));
  return {
    id,
    at: now.toISOString(),
    method,
    amount: applied,
    ...(method === 'CASH' && given > applied ? { tendered: given, change: round2(given - applied) } : {}),
    ...(reference ? { reference: String(reference).slice(0, 100) } : {}),
  };
}

/** Collections taken on a given day, from any sale. */
function collectionsOn(sales, key, timeZone) {
  const out = [];
  for (const s of sales) for (const c of s.collections || []) if (dayOf(c.at, timeZone) === key) out.push(c);
  return out;
}

// ----------------------------------------------------------------- expenses ---

export function buildExpense({ id, amount, note, category, method = 'CASH', now = new Date() }) {
  amount = round2(Number(amount));
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter the amount, for example 250.');
  note = String(note || '').trim();
  if (!note) throw new Error('Say what it was for, for example Vegetables.');
  return { id, at: now.toISOString(), amount, note: note.slice(0, 120), category: String(category || '').trim().slice(0, 40), method: method === 'CASH' ? 'CASH' : 'OTHER' };
}

// ---------------------------------------------------------------- the books ---

/** One day's money on this phone. `float` is the cash in the drawer when the day opened. */
export function dayBooks({ sales, refunds, expenses, float = 0, timeZone, day = today(undefined, timeZone) }) {
  const s = sales.filter((x) => dayOf(x.soldAt, timeZone) === day);
  const r = refunds.filter((x) => dayOf(x.at, timeZone) === day);
  const e = expenses.filter((x) => dayOf(x.at, timeZone) === day);
  const col = collectionsOn(sales, day, timeZone);
  const byMethod = { CASH: 0, UPI: 0, CARD: 0, OTHER: 0 };
  let gross = 0;
  let tax = 0;
  let discount = 0;
  for (const x of s) {
    gross += x.bill.total;
    tax += x.bill.tax;
    discount += x.bill.discountAmount;
    for (const p of x.payments) byMethod[p.method] = round2((byMethod[p.method] || 0) + p.amount);
  }
  // Money owed on today's bills, and money collected today on any earlier bill (it is in the drawer today).
  const dueToday = round2(s.reduce((n, x) => n + dueOf(x), 0));
  const collected = round2(col.reduce((n, c) => n + c.amount, 0));
  for (const c of col) byMethod[c.method] = round2((byMethod[c.method] || 0) + c.amount);
  const refundTotal = round2(r.reduce((n, x) => n + x.amount, 0));
  const refundCash = round2(r.filter((x) => x.method === 'CASH').reduce((n, x) => n + x.amount, 0));
  const refundTax = round2(r.reduce((n, x) => n + x.tax, 0));
  const expenseTotal = round2(e.reduce((n, x) => n + x.amount, 0));
  const expenseCash = round2(e.filter((x) => x.method === 'CASH').reduce((n, x) => n + x.amount, 0));
  return {
    day,
    sales: s.length,
    gross: round2(gross),
    refundTotal,
    net: round2(gross - refundTotal),
    tax: round2(tax - refundTax),
    discount: round2(discount),
    byMethod,
    dueToday,
    collected,
    serviceCharge: round2(s.reduce((n, x) => n + (x.bill.serviceCharge || 0), 0)),
    expenseTotal,
    expenseCash,
    profit: round2(gross - refundTotal - expenseTotal),
    // Cash that should be in the drawer: float + cash taken (sales and collections) - cash paid out.
    expectedCash: round2(Number(float || 0) + byMethod.CASH - refundCash - expenseCash),
    cashIn: byMethod.CASH,
    refundCash,
  };
}

/** Total of net sales, refunds and expenses between two day keys (inclusive). */
export function rangeBooks({ sales, refunds, expenses, from, to, timeZone }) {
  const within = (iso) => {
    const k = dayOf(iso, timeZone);
    return k >= from && k <= to;
  };
  const s = sales.filter((x) => within(x.soldAt));
  const items = new Map();
  for (const x of s) for (const i of x.items) items.set(i.name, (items.get(i.name) || 0) + i.quantity);
  const gross = round2(s.reduce((n, x) => n + x.bill.total, 0));
  const refundTotal = round2(refunds.filter((x) => within(x.at)).reduce((n, x) => n + x.amount, 0));
  const expenseTotal = round2(expenses.filter((x) => within(x.at)).reduce((n, x) => n + x.amount, 0));
  return {
    from,
    to,
    sales: s.length,
    gross,
    refundTotal,
    net: round2(gross - refundTotal),
    expenseTotal,
    profit: round2(gross - refundTotal - expenseTotal),
    top: [...items.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, qty]) => ({ name, qty })),
  };
}

/** What the cashier counted against what the books say should be there. */
export function closeDay({ books, counted, now = new Date() }) {
  counted = round2(Number(counted));
  if (!Number.isFinite(counted) || counted < 0) throw new Error('Enter the cash you counted, for example 5400.');
  return {
    day: books.day,
    closedAt: now.toISOString(),
    expectedCash: books.expectedCash,
    countedCash: counted,
    difference: round2(counted - books.expectedCash), // negative = cash is short
    net: books.net,
    gross: books.gross,
    refundTotal: books.refundTotal,
    expenseTotal: books.expenseTotal,
    sales: books.sales,
  };
}

// ------------------------------------------------------------------- export ---

/** One CSV cell: quoted when needed, and never starting with a formula character. */
export function cell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const row = (a) => a.map(cell).join(',');

export function salesCsv(sales, refunds = [], timeZone) {
  const head = ['Bill', 'Server order', 'Date', 'Time', 'Type', 'Table', 'Customer', 'Taken by', 'Items', 'Subtotal', 'Discount', 'Service charge', 'Tax', 'Total', 'Refunded', 'Payments', 'Due', 'Status'];
  const out = [row(head)];
  for (const s of [...sales].sort((a, b) => (a.soldAt < b.soldAt ? -1 : 1))) {
    const [day, time] = localMinute(s.soldAt, timeZone).split('T');
    out.push(
      row([
        s.localNumber,
        s.serverOrderNumber || '',
        day,
        time,
        s.type,
        s.tableLabel || '',
        s.customer ? [s.customer.name, s.customer.phone].filter(Boolean).join(' ') : '',
        s.staffName || '',
        s.items.map((i) => `${i.quantity} x ${i.name}`).join('; '),
        s.bill.subtotal,
        s.bill.discountAmount,
        s.bill.serviceCharge || 0,
        s.bill.tax,
        s.bill.total,
        refundedTotal(s, refunds),
        [...s.payments, ...(s.collections || [])].map((p) => `${p.method} ${p.amount}`).join('; '),
        dueOf(s),
        s.status,
      ]),
    );
  }
  return out.join('\r\n') + '\r\n';
}

export function expensesCsv(expenses, timeZone) {
  const out = [row(['Date', 'Time', 'What for', 'Category', 'Paid by', 'Amount'])];
  for (const e of [...expenses].sort((a, b) => (a.at < b.at ? -1 : 1))) {
    const [day, time] = localMinute(e.at, timeZone).split('T');
    out.push(row([day, time, e.note, e.category, e.method === 'CASH' ? 'Cash' : 'Other', e.amount]));
  }
  return out.join('\r\n') + '\r\n';
}

export const BACKUP_FORMAT = 'orderrestro-standalone-backup';

/** Everything on the phone (never the password) as one JSON file. */
export function backupJson(data, now = new Date()) {
  return JSON.stringify({ format: BACKUP_FORMAT, version: 1, savedAt: now.toISOString(), ...data });
}

/** Parse and sanity-check a backup file; throws a plain message when it is not one of ours. */
export function parseBackup(text) {
  let b;
  try {
    b = JSON.parse(text);
  } catch {
    throw new Error('That file is not an TellerKlar backup.');
  }
  if (!b || b.format !== BACKUP_FORMAT) throw new Error('That file is not an TellerKlar backup.');
  if (b.version !== 1) throw new Error('This backup was made by a newer version of the app. Update the app first.');
  const arr = (x) => (Array.isArray(x) ? x : []);
  if (!b.snapshot || !Array.isArray(b.snapshot.items)) throw new Error('The backup has no menu in it.');
  return { snapshot: b.snapshot, sales: arr(b.sales), orders: arr(b.orders), kots: arr(b.kots), refunds: arr(b.refunds), expenses: arr(b.expenses), shifts: arr(b.shifts), reservations: arr(b.reservations), events: Array.isArray(b.events) ? b.events : undefined, counters: b.counters && typeof b.counters === 'object' ? b.counters : undefined, savedAt: b.savedAt };
}
