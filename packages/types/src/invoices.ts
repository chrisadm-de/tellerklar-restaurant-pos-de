import { z } from "zod";

/**
 * B2B outgoing invoices (Rechnung / XRechnung groundwork).
 *
 * A B2B invoice is NOT a POS receipt: the guest did not pay at the counter —
 * an invoice is issued to a business customer (BT-75/BT-3 in EN 16931 terms)
 * and paid later on account. Fiscal (DE): the invoice is submitted to
 * fiskaltrust with receipt case …000C (InvoiceB2B), not …0001.
 *
 * Stage 1 delivers: customer billing data, the invoice model, the fiscal case
 * and endpoints to issue/list invoices. The structured CII/XRechnung export
 * ships in stage 2; fields here already carry everything its writer needs
 * (numbered positions, net/tax per rate, buyer VAT ID, reference strings).
 */

/** EN 16931 buyer reference (BT-10), free-form company ordering reference. */
export const invoicePartySchema = z.object({
  /** Company / person name (BT-27/BT-44). Required by EN 16931. */
  name: z.string().trim().min(1).max(200),
  /** Street + number + building, one line (BT-35/BT-50). */
  line1: z.string().trim().min(1).max(200),
  city: z.string().trim().min(1).max(100),
  zip: z.string().trim().min(1).max(20),
  /** ISO 3166-1 alpha-2, e.g. "DE" (BT-40/BT-55). */
  countryCode: z.string().trim().length(2).toUpperCase(),
  /** USt-IdNr. of the buyer (BT-48) — the B2B discriminator. */
  vatId: z
    .string()
    .trim()
    .max(40)
    .optional()
    .or(z.literal("")),
  email: z.string().email().optional().or(z.literal("")),
});
export type InvoicePartyDto = z.infer<typeof invoicePartySchema>;

export const invoiceLineSchema = z.object({
  /** Free text for the service rendered, e.g. "Catering 2026-12-04" (BT-154). */
  description: z.string().trim().min(1).max(600),
  quantity: z.number().positive().max(1_000_000),
  /** ISO 4217 unit price, NET, in the restaurant currency (BT-146). */
  unitNet: z.number().nonnegative(),
  /** VAT rate percent applied to this line, e.g. 19 or 7 (BT-152). */
  vatRate: z.number().min(0).max(100),
});
export type InvoiceLineDto = z.infer<typeof invoiceLineSchema>;

export const createInvoiceSchema = z.object({
  branchId: z.string().min(1),
  customerId: z.string().min(1),
  /** Optional order reference (BT-25): link the invoice to a paid order. */
  orderId: z.string().min(1).optional(),
  /** EN 16931 due-date offset in days from issue date (BT-9 basis). */
  dueDays: z.number().int().min(0).max(365).default(14),
  /** Optional purchase-order reference of the buyer (BT-13). */
  buyerReference: z.string().trim().max(200).optional().or(z.literal("")),
  lines: z.array(invoiceLineSchema).min(1).max(500),
});
export type CreateInvoiceDto = z.infer<typeof createInvoiceSchema>;

export const sendInvoiceEmailSchema = z.object({
  branchId: z.string().min(1),
  /** Recipient; defaults to the buyer billing e-mail in the UI. */
  to: z.string().email(),
});
export type SendInvoiceEmailDto = z.infer<typeof sendInvoiceEmailSchema>;

/** Issued invoice as returned to the UI. */
export interface InvoiceDto {
  id: string;
  invoiceNumber: string;
  branchId: string;
  customerId: string;
  customerName: string;
  orderId: string | null;
  issuedAt: string;
  dueAt: string;
  /** ISO 4217 code; restaurants invoice in their branch currency. */
  currency: string;
  buyerReference: string | null;
  /** Buyer snapshot as written at issue time (audit-stable). */
  buyer: {
    name: string;
    line1: string;
    city: string;
    zip: string;
    countryCode: string;
    vatId: string | null;
    email: string | null;
  };
  status: "ISSUED" | "PAID" | "CANCELLED";
  netTotal: number;
  taxTotal: number;
  grossTotal: number;
  /** Per VAT-rate breakdown (BG-23) — the XRechnung writer's direct input. */
  taxBreakdown: {
    vatRate: number;
    net: number;
    tax: number;
    gross: number;
  }[];
  lines: {
    description: string;
    quantity: number;
    unitNet: number;
    vatRate: number;
    lineNet: number;
    lineTax: number;
  }[];
  /** Fiscal row state from fiskaltrust (null until a DE submission exists). */
  fiscal: {
    status: "PENDING" | "SUBMITTED" | "FAILED";
    ftReceiptIdentification: string | null;
    receiptCase: string;
  } | null;
}

export const invoiceListQuerySchema = z.object({
  branchId: z.string().min(1),
  status: z.enum(["ISSUED", "PAID", "CANCELLED"]).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});
export type InvoiceListQueryDto = z.infer<typeof invoiceListQuerySchema>;

export const invoiceCustomerBillingSchema = z.object({
  /** Company / legal name for invoices (BT-44). Empty = no B2B billing data. */
  billingName: z.string().trim().max(200).optional().or(z.literal("")),
  /** Street + number (BT-50). */
  billingLine1: z.string().trim().max(200).optional().or(z.literal("")),
  billingCity: z.string().trim().max(100).optional().or(z.literal("")),
  billingZip: z.string().trim().max(20).optional().or(z.literal("")),
  /** ISO 3166-1 alpha-2 (BT-55). */
  billingCountryCode: z
    .string()
    .trim()
    .max(2)
    .toUpperCase()
    .optional()
    .or(z.literal("")),
  /** USt-IdNr. (BT-48). Checked for German format when non-empty. */
  billingVatId: z
    .string()
    .trim()
    .max(40)
    .optional()
    .or(z.literal("")),
  /** Invoice e-mail (BT-43) — defaults to the customer's e-mail when empty. */
  billingEmail: z.string().email().optional().or(z.literal("")),
});
export type InvoiceCustomerBillingDto = z.infer<typeof invoiceCustomerBillingSchema>;

/** Rounded to 2 decimals with the same helper semantics as the backend. */
export function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

/** Line net/tax from unit price, quantity and VAT rate. */
export function invoiceLineTotals(line: {
  quantity: number;
  unitNet: number;
  vatRate: number;
}): { lineNet: number; lineTax: number } {
  const lineNet = round2(line.quantity * line.unitNet);
  const lineTax = round2((lineNet * line.vatRate) / 100);
  return { lineNet, lineTax };
}

/** Per-rate aggregation for BT-116..BT-122 (BG-23 VAT breakdown). */
export function invoiceTaxBreakdown(lines: {
  vatRate: number;
  lineNet: number;
  lineTax: number;
}[]): {
  vatRate: number;
  net: number;
  tax: number;
  gross: number;
}[] {
  const byRate = new Map<number, { net: number; tax: number }>();
  for (const l of lines) {
    const cur = byRate.get(l.vatRate) ?? { net: 0, tax: 0 };
    cur.net += l.lineNet;
    cur.tax += l.lineTax;
    byRate.set(l.vatRate, cur);
  }
  return [...byRate.entries()]
    .sort(([a], [b]) => a - b)
    .map(([vatRate, v]) => {
      const net = round2(v.net);
      const tax = round2(v.tax);
      return { vatRate, net, tax, gross: round2(net + tax) };
    });
}

/** Invoice totals from the breakdown (BT-106/BT-109/BT-112). */
export function invoiceTotals(breakdown: {
  net: number;
  tax: number;
}[]): { netTotal: number; taxTotal: number; grossTotal: number } {
  const netTotal = round2(breakdown.reduce((s, b) => s + b.net, 0));
  const taxTotal = round2(breakdown.reduce((s, b) => s + b.tax, 0));
  return { netTotal, taxTotal, grossTotal: round2(netTotal + taxTotal) };
}

/** German USt-IdNr. syntax check (DE + 9 digits) for non-empty VAT IDs. */
export function isValidDeVatId(vatId: string): boolean {
  return /^DE[0-9]{9}$/.test(vatId.trim().toUpperCase());
}
