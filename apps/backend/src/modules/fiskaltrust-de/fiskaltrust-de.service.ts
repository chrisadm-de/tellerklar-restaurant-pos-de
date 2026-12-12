/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-base-to-string --
   Receipt payloads and provider responses are parsed from JSON stored in the database and from the
   middleware's own (untyped) reply shape; every value is re-validated before it is signed or stored. */
/**
 * fiskaltrust-de.service.ts — KassenSichV fiscalisation via fiskaltrust.Middleware
 *
 * Every paid German sale must carry a TSE signature (§146a AO). The signing
 * itself is done by fiskaltrust.Middleware, deployed either
 *   - as BYODC (bring your own datacenter): a container in the same LAN,
 *     called over plain HTTP at POST /json/v1/sign — the offline-first path, or
 *   - as fiskaltrust Cloud: POST /v2/sign with CashBox headers.
 * This module never signs anything itself; it builds the ReceiptRequest,
 * stores the fiscal row inside the checkout transaction, and submits it.
 *
 * Structure follows the fiskaltrust ReceiptRequest/ReceiptResponse shape. The
 * *case values* are country-specific: Germany's tables publish v=0
 * (0x4445_0000_…). See fiskaltrust-de.constants.ts.
 *
 * Guarantees, in the order they matter:
 *   1. A paid sale never exists without a fiscal row: recordPaidOrder() writes
 *      the PENDING row in the same $transaction as the OPEN→PAID update, so a
 *      failure rolls the payment back.
 *   2. Sandbox rows are never submitted to a production middleware after the
 *      URL is switched (status filter carries the sandbox flag).
 *   3. A provider outage never silently drops a receipt: retryCount increments,
 *      FAILED only at MAX_RETRIES, the error is stored.
 *
 * Env:
 *   FISKALTRUST_DE_ENABLED      "true" activates the module
 *   FISKALTRUST_DE_MODE         "byodc" (default) | "cloud"
 *   FISKALTRUST_DE_URL          BYODC base (http://fiskaltrust-middleware:80)
 *                               or cloud base (https://pos-api.fiskaltrust.cloud)
 *   FISKALTRUST_DE_CASHBOX_ID   cloud only: CashBox GUID (header x-cashbox-id)
 *   FISKALTRUST_DE_ACCESS_TOKEN cloud only: CashBox access token
 *   FISKALTRUST_DE_POS_SYSTEM_ID stable POS-software UUID (mandatory for the portal)
 *   FISKALTRUST_DE_TERMINAL_ID  station id (default "tellerklar-backend")
 *
 * License: AGPL-3.0-only (same as TellerKlar)
 */

import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { round2 } from '../../common/money';
import {
  FiskaltrustDeConfigService,
  type FtConfig,
} from './fiskaltrust-de.config';
import {
  RECEIPT_CASE_POS,
  RECEIPT_CASE_CANCEL,
  RECEIPT_CASE_DAILY_CLOSING,
  RECEIPT_CASE_INVOICE_B2B,
  RECEIPT_FLAG_IS_RETURN,
  ITEM_RETURN_FLAG,
  PAY_TIP,
  GERMAN_VAT_RATES,
  chargeItemCase,
  payItemCase,
  payItemCaseFor,
  payMethodLabelFor,
} from './fiskaltrust-de.constants';

type Tx = Prisma.TransactionClient;

const BATCH = 100;
const API_TIMEOUT = 15_000;
const MAX_RETRIES = 10;

// Global flag marking a charge item as a discount/extra for the previous
// position (gggg = 0004). Negative amount = discount. Same flag value as the
// general table, independent of the market's version nibble.
// Source: general/reference-tables — ChargeItem flags.
const DISCOUNT_FLAG = 0x0000000000040000n;

// ─── Request / response shapes (fiskaltrust ReceiptRequest / ReceiptResponse) ──

interface FtChargeItem {
  Quantity: number;
  Description: string;
  Amount: number;
  VATRate: number;
  Position: number;
  ftChargeItemCase?: bigint;
}

interface FtPayItem {
  Description: string;
  Amount: number;
  Position: number;
  ftPayItemCase: bigint;
  /** Terminal-slip lines (cbPayItemLines); rendered after the payments. */
  ftPayItemCaseData?: { cbPayItemLines: string[] };
}

interface FtSignature {
  ftSignatureType: string; // kept as string → BigInt (Int64, unsafe as Number)
  ftSignatureFormat: number;
  data: string;
  caption: string;
}

/** Parsed signature data for receipt printing. */
export interface ReceiptFt {
  qrCodeData: string; // KassenSichV QR content (0x…0001)
  receiptIdentification: string;
  receiptNumber: string;
  receiptMoment: string;
  tseSerial: string;
  transactionNumber: string;
  signatureCounter: string;
  sandbox: boolean;
}

interface ReceiptResponse {
  ftReceiptIdentification?: string;
  ftReceiptMoment?: string;
  ftSignatures?: Array<Record<string, unknown>>;
  ftState?: string;
  ftStateData?: unknown;
  ftReceiptJournal?: {
    ftReceiptNumber?: number | string;
    ftReceiptMoment?: string;
    ftReceiptIdentification?: string;
    ftReceiptHash?: string;
  };
}

/** Pre-process the raw JSON so Int64 fields survive as strings, not rounded doubles. */
function parseResponse(raw: string): ReceiptResponse {
  // 0x4445… is far above 2^53; JSON.parse would round the low bits, and the
  // low 12 bits are exactly what identifies the signature kind. Quote the
  // Int64 fields before parsing so they arrive intact.
  const safe = raw.replace(
    /"(ftSignatureType|ftState)"\s*:\s*(-?\d{10,})/g,
    '"$1":"$2"',
  );
  return JSON.parse(safe) as ReceiptResponse;
}

/** Normalise the three spellings fiskaltrust uses for a signature entry. */
function normaliseSignatures(
  raw: Array<Record<string, unknown>> | undefined,
): FtSignature[] {
  return (raw ?? []).map((s) => ({
    ftSignatureType: String(s.ftSignatureType ?? s.ftSignaturetype ?? '0'),
    ftSignatureFormat: Number(s.ftSignatureFormat ?? s.format ?? 0),
    data: String(s.data ?? s.Data ?? s.ftSignature ?? ''),
    caption: String(s.caption ?? s.Caption ?? s.ftSignatureCaption ?? ''),
  }));
}

/** Match a signature by the low 12 bits of its type (sss), with caption fallback. */
function sigOf(sigs: FtSignature[], sss: bigint, captionFallback?: string) {
  const byCase = sigs.find((s) => {
    try {
      return (BigInt(s.ftSignatureType) & 0xfffn) === sss;
    } catch {
      return false;
    }
  });
  if (byCase) return byCase;
  if (!captionFallback) return undefined;
  const needle = captionFallback.toLowerCase();
  return sigs.find((s) => s.caption.toLowerCase().includes(needle));
}

@Injectable()
export class FiskaltrustDeService {
  private readonly logger = new Logger(FiskaltrustDeService.name);
  private sending = false;
  private readonly ftCfg: FiskaltrustDeConfigService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    ftCfg?: FiskaltrustDeConfigService,
  ) {
    // Optional so the existing unit specs can build the service with a fake
    // config and no Nest container; Nest still injects the real one.
    this.ftCfg = ftCfg ?? new FiskaltrustDeConfigService(prisma, config);
  }

  // ─── Configuration ─────────────────────────────────────────────────────────
  //
  // Every connection value is resolved per branch: the branch's
  // FiskaltrustDeSettings row wins, otherwise the environment applies. The old
  // getters read a single global environment, so a second branch would have
  // signed against the first branch's CashBox.

  /** Resolved config for one branch, or the environment when none is known. */
  private async cfgFor(branchId?: string | null): Promise<FtConfig> {
    return branchId ? this.ftCfg.resolve(branchId) : this.ftCfg.envResolved();
  }

  // ─── Health ────────────────────────────────────────────────────────────────

  /**
   * Reachability probe. BYODC answers /health/live with 200. Cloud answers
   * POST /v2/echo with any status (it is the documented reachability probe).
   */
  async health(branchId?: string): Promise<boolean> {
    const cfg = await this.cfgFor(branchId);
    try {
      if (cfg.mode === 'byodc') {
        const res = await fetch(`${cfg.baseUrl}/health/live`, {
          signal: AbortSignal.timeout(5_000),
        });
        return res.ok;
      }
      const res = await fetch(`${cfg.baseUrl}/v2/echo`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cashbox-id': cfg.cashboxId,
          'x-cashbox-accesstoken': cfg.accessToken,
          'x-operation-id': randomUUID(),
        },
        body: '{}',
        signal: AbortSignal.timeout(5_000),
      });
      // Any HTTP answer proves the host is up; auth/validation are separate.
      return res.status < 600;
    } catch (err) {
      this.logger.warn(
        `fiskaltrust health check failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  // ─── Fiscal record at checkout ─────────────────────────────────────────────

  /**
   * Writes the PENDING fiscal row for a paid order, inside the caller's
   * transaction. A no-op when the module is off or the branch is not German —
   * the country gate is what stops a German branch being fiscalised with
   * Greek/Indian assumptions (the bug the myDATA module has: it gates on the
   * env flag alone).
   */
  async recordPaidOrder(tx: Tx, orderId: string): Promise<void> {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        items: true,
        payments: true,
        branch: { select: { country: true, taxRegime: true } },
      },
    });

    // Germany only. This is the gate myDATA lacks: gating on the env flag
    // alone would fiscalise a German branch with the wrong market's assumptions.
    // A DE branch is country 'DE'; EU_VAT alone is not enough (that is also
    // Spain/Italy/France), so do not OR them.
    if (order.branch.country !== 'DE') return;

    // Resolve after the country gate so a non-German branch costs no settings
    // lookup, and so a disabled branch writes no fiscal row at all.
    const cfg = await this.cfgFor(order.branchId);
    if (!cfg.enabled) return;

    // Idempotent: one SALE row per order. A retried checkout reaches here again.
    const existing = await tx.ftReceipt.findFirst({
      where: { orderId, documentType: 'SALE' },
      select: { id: true },
    });
    if (existing) return;

    const { chargeItems, payItems } = this.buildItems(order);

    await tx.ftReceipt.create({
      data: {
        orderId,
        orderNumber: order.orderNumber,
        branchId: order.branchId,
        documentType: 'SALE',
        receiptCase: RECEIPT_CASE_POS,
        chargeItems: JSON.stringify(
          chargeItems.map((ci) => ({
            ...ci,
            ftChargeItemCase: ci.ftChargeItemCase?.toString(),
          })),
        ),
        payItems: JSON.stringify(
          payItems.map((pi) => ({
            ...pi,
            ftPayItemCase: pi.ftPayItemCase.toString(),
          })),
        ),
        totalAmount: Number(order.totalAmount),
        currency: 'EUR',
        cbReceiptMoment: order.billedAt ?? order.updatedAt ?? new Date(),
        status: 'PENDING',
        sandbox: cfg.sandbox,
      },
    });

    this.logger.debug(
      `FtReceipt created for order ${order.orderNumber} (pending signature)`,
    );
  }

  /**
   * Fiscal record for a refund of a paid sale.
   *
   * KassenSichV never edits a receipt, so a refund is its own document: a
   * POS receipt flagged as a return, referencing the sale it reverses. Writing
   * it in the same transaction as the money movement gives the same guarantee
   * as the sale — money may not leave without a fiscal record.
   *
   * Full refund: the receipt-level IsReturn flag is set and every original line
   * is inverted. Partial refund: only the returned units carry the item flag.
   */
  async recordRefund(
    tx: Tx,
    orderId: string,
    refundId: string,
    refundAmount: number,
    method: string,
    returnedItems?: { orderItemId: string; quantity: number }[],
    cardFunding?: string | null,
    cardTerminalLines?: string | null,
  ): Promise<void> {
    // Idempotent: refundId is unique on the row, so a replayed refund cannot
    // fiscalise twice.
    const existing = await tx.ftReceipt.findFirst({
      where: { refundId },
      select: { id: true },
    });
    if (existing) return;

    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        items: true,
        branch: { select: { country: true } },
      },
    });

    if (order.branch.country !== 'DE') return;

    const cfg = await this.cfgFor(order.branchId);
    if (!cfg.enabled) return;

    // Without a sale record there is nothing to correct: the module was off
    // when the sale happened, and a refund document would reference a receipt
    // the TSE never saw.
    const sale = await tx.ftReceipt.findFirst({
      where: {
        orderId,
        documentType: 'SALE',
        status: { in: ['SUBMITTED', 'PENDING'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!sale) {
      this.logger.warn(
        `Refund ${refundId}: no fiskaltrust sale receipt for order ${orderId} — no fiscal record written`,
      );
      return;
    }

    const saleTotal = Number(order.totalAmount);
    // A refund completes the reversal only when the CUMULATIVE refunded money
    // (prior refunds + this one) reaches the sale total. Comparing this refund
    // alone misclassifies the final slice of a series of partial refunds as a
    // partial (it is the one that finishes the reversal) and wrongly flags a
    // single refund as full when prior refunds already reversed part of the
    // sale.
    const priorRefunded = await tx.refund.aggregate({
      where: { orderId, id: { not: refundId } },
      _sum: { amount: true },
    });
    const refundedBefore = round2(Number(priorRefunded._sum.amount ?? 0));
    const isFullRefund =
      round2(refundedBefore + refundAmount) >= saleTotal - 0.005;
    const grossSum = round2(
      order.items.reduce((sum, i) => sum + Number(i.lineTotal), 0),
    );

    const returnedByItem = new Map<string, number>();
    for (const ret of returnedItems ?? []) {
      returnedByItem.set(
        ret.orderItemId,
        (returnedByItem.get(ret.orderItemId) ?? 0) + ret.quantity,
      );
    }

    const chargeItems: FtChargeItem[] = [];
    let position = 0;

    for (const item of order.items) {
      const vatRate = Number(item.taxRateSnapshot);
      const itemCase = chargeItemCase(vatRate);
      // Same treatment as the sale builder: a rate outside the German table
      // cannot carry a code, but the line itself must not disappear from the
      // correction — dropping it would make the refund receipt total diverge
      // from the money actually paid back, which the middleware rejects. The
      // docs allow omitting ftChargeItemCase as a fallback; the sale already
      // logged the bad article master data.
      if (itemCase === undefined) {
        this.logger.error(
          `Refund item "${item.nameSnapshot ?? item.id}" carries VAT rate ${vatRate}%, which is not a German ` +
            `(valid: ${[...GERMAN_VAT_RATES].sort((a, b) => a - b).join(', ')}%). ` +
            'The line is included without a case value — fix the article master data.',
        );
      }

      let quantity: number;
      let amount: number;

      if (isFullRefund) {
        quantity = Number(item.quantity ?? 1);
        amount = -Math.abs(Number(item.lineTotal));
      } else if (returnedByItem.size > 0) {
        const qtyBack = returnedByItem.get(item.id) ?? 0;
        if (qtyBack <= 0) continue;
        const unitPrice =
          Number(item.lineTotal) / Math.max(1, Number(item.quantity ?? 1));
        quantity = qtyBack;
        amount = -(unitPrice * qtyBack);
      } else {
        // Money-only partial refund: spread the amount over the original lines
        // by value, so every VAT bucket is reversed with the tax it carried.
        const share =
          grossSum > 0 ? (refundAmount * Number(item.lineTotal)) / grossSum : 0;
        if (round2(share) <= 0) continue;
        quantity = Number(item.quantity ?? 1);
        amount = -share;
      }

      position += 1;
      chargeItems.push({
        Quantity: quantity,
        Description: (item.nameSnapshot ?? `Item ${position}`).slice(0, 200),
        Amount: round2(amount),
        VATRate: vatRate,
        Position: position,
        ftChargeItemCase:
          itemCase === undefined ? undefined : itemCase | ITEM_RETURN_FLAG,
      });
    }

    if (chargeItems.length === 0) {
      this.logger.warn(
        `Refund ${refundId}: no charge lines could be built — no fiscal record written`,
      );
      return;
    }

    // Σ charge items must equal Σ pay items: the refunded money is the pay item,
    // flagged as a return because it was collected once and is being paid back.
    const chargeSum = round2(
      chargeItems.reduce((sum, ci) => sum + ci.Amount, 0),
    );
    // Money-only partial refunds spread over lines can never drop below the
    // refunded amount, but itemised returns after prior partial refunds can:
    // the sale's own rounding drift lives on the lines. If the reversal lines
    // do not add up to the refunded money, the middleware rejects the receipt;
    // surface the imbalance here instead of burning a middleware round trip.
    if (Math.abs(chargeSum - round2(refundAmount)) > 0.01) {
      this.logger.error(
        `Refund ${refundId}: Σ charge items (${chargeSum}) does not match the ` +
          `refunded amount (${round2(refundAmount)}) — the receipt would fail ` +
          'receipt validation. Check order ' +
          `${order.orderNumber} for manual rounding drift.`,
      );
    }
    let slipLines: string[] | null = null;
    if (cardTerminalLines) {
      try {
        const parsed: unknown = JSON.parse(cardTerminalLines);
        if (Array.isArray(parsed)) {
          slipLines = parsed.filter((l): l is string => typeof l === 'string');
        }
      } catch {
        this.logger.warn(
          'cardTerminalLines on a refund is not a JSON string array — printing none',
        );
      }
    }
    const payItems: FtPayItem[] = [
      {
        Description: payMethodLabelFor(method, cardFunding),
        Amount: chargeSum,
        Position: 1,
        ftPayItemCase: payItemCaseFor(method, cardFunding) | ITEM_RETURN_FLAG,
        ftPayItemCaseData:
          slipLines && slipLines.length > 0
            ? { cbPayItemLines: slipLines }
            : undefined,
      },
    ];

    await tx.ftReceipt.create({
      data: {
        orderId,
        orderNumber: `REFUND-${order.orderNumber}`,
        branchId: order.branchId,
        documentType: 'REFUND',
        // A full refund carries the receipt-level return flag; a partial one
        // relies on the item flags alone.
        receiptCase: isFullRefund
          ? RECEIPT_CASE_POS | RECEIPT_FLAG_IS_RETURN
          : RECEIPT_CASE_POS,
        chargeItems: JSON.stringify(
          chargeItems.map((ci) => ({
            ...ci,
            ftChargeItemCase: ci.ftChargeItemCase?.toString(),
          })),
        ),
        payItems: JSON.stringify(
          payItems.map((pi) => ({
            ...pi,
            ftPayItemCase: pi.ftPayItemCase.toString(),
          })),
        ),
        totalAmount: chargeSum,
        currency: 'EUR',
        cbReceiptMoment: new Date(),
        status: 'PENDING',
        sandbox: cfg.sandbox,
        refundId,
        originalReceiptId: sale.id,
      },
    });

    this.logger.debug(
      `FtReceipt created for refund of ${order.orderNumber} ` +
        `(${isFullRefund ? 'full' : 'partial'}, pending signature)`,
    );
  }

  /**
   * Fiscal record for a day closing (Tagesabschluss, receipt case 0x4445…0007).
   *
   * KassenSichV: closing the till is a business case of its own — a
   * daily-closing receipt that summarises the day and closes the TSE's day
   * context. The row goes into the same FtReceipt queue as sale/refund
   * receipts, so the existing 5-minute retry worker signs it with no extra
   * wiring; ordering is by createdAt, so the closing receipt is signed after
   * the day's sales but nothing depends on a precise gap.
   *
   * Idempotency: cbReceiptReference (orderNumber column) carries
   * `daily-<branchId>-<businessDate>`, and the unique-ish guard is a
   * findFirst for that reference before creating the row — a double
   * closeDay call cannot fiscalise the same day twice.
   */
  async recordDailyClosing(input: {
    branchId: string;
    businessDate: string; // YYYY-MM-DD
    cashSales: number;
    cashExpenses: number;
    payIns: number;
    payouts: number;
  }): Promise<void> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: input.branchId },
      select: { country: true },
    });
    if (branch?.country !== 'DE') return;

    const cfg = await this.cfgFor(input.branchId);
    if (!cfg.enabled) return;

    const reference = `daily-${input.branchId}-${input.businessDate}`;

    // Net till movement of the day: what the closing receipt summarises. Pay
    // items describe the cash flow; charge items stay empty because a
    // Tagesabschluss sells nothing (the day's sales were signed as their own
    // POS receipts).
    const net = round2(
      input.cashSales + input.payIns - input.payouts - input.cashExpenses,
    );
    const payItems: FtPayItem[] = [
      {
        Description: payMethodLabelFor('CASH'),
        Amount: net,
        Position: 1,
        ftPayItemCase: payItemCase('CASH'),
      },
    ];

    try {
      await this.prisma.ftReceipt.create({
        data: {
          // No Order exists behind a Tagesabschluss; orderId carries the stable
          // daily reference instead (cbReceiptReference must stay identical on
          // retries). documentType distinguishes the class for DSFinV-K.
          orderId: reference,
          orderNumber: reference,
          branchId: input.branchId,
          documentType: 'DAILY_CLOSING',
          receiptCase: RECEIPT_CASE_DAILY_CLOSING,
          chargeItems: JSON.stringify([]),
          payItems: JSON.stringify(
            payItems.map((pi) => ({
              ...pi,
              ftPayItemCase: pi.ftPayItemCase.toString(),
            })),
          ),
          totalAmount: net,
          currency: 'EUR',
          cbReceiptMoment: new Date(),
          status: 'PENDING',
          sandbox: cfg.sandbox,
        },
      });
    } catch (err) {
      // Database-enforced idempotency (partial unique index on orderNumber
      // WHERE documentType='DAILY_CLOSING'): a concurrent closeDay lost the race
      // and the day already carries exactly one closing receipt — treat P2002
      // as success instead of creating a second TSE Tagesabschluss signature.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        this.logger.log(
          `Daily closing for ${input.businessDate} already fiscalised (unique index), skipping`,
        );
        return;
      }
      throw err;
    }

    this.logger.log(
      `FtReceipt daily closing created for ${input.businessDate} (pending signature)`,
    );
  }

  /**
   * Fiscal record for an issued B2B invoice (Rechnung, receipt case …000C).
   *
   * An invoice is NOT a POS receipt: nothing was paid at the counter, so it
   * fiscalises the DOCUMENT (the issued claim against the buyer), not a sale
   * moment. Charge items mirror the invoice lines (net + VAT per rate), the
   * single pay item is the receivable (SEPA/bank transfer case) so the
   * KassenSichV invariant Σ charge === Σ pay still holds. Written in the
   * caller's issuing transaction — an issued invoice is never unsigned.
   */
  async recordInvoice(
    tx: Tx,
    invoice: {
      id: string;
      invoiceNumber: string;
      branchId: string;
      issuedAt: Date;
      currency: string;
      netTotal: unknown;
      taxTotal: unknown;
      grossTotal: unknown;
      lines: Array<{
        position: number;
        description: string;
        quantity: unknown;
        unitNet: unknown;
        vatRate: unknown;
        lineNet: unknown;
        lineTax: unknown;
      }>;
    },
  ): Promise<void> {
    const branch = await tx.branch.findUnique({
      where: { id: invoice.branchId },
      select: { country: true },
    });
    if (branch?.country !== 'DE') return;

    const cfg = await this.cfgFor(invoice.branchId);
    if (!cfg.enabled) return;

    const chargeItems: FtChargeItem[] = invoice.lines.map((l) => ({
      Description: l.description,
      Quantity: Number(l.quantity),
      Amount: round2(Number(l.lineNet) + Number(l.lineTax)),
      // EN 16931 charges net; the VAT goes in VATRate so the middleware can
      // recompute gross per line — identical to the POS receipt layout.
      VATRate: Number(l.vatRate),
      Position: l.position,
      ftChargeItemCase: chargeItemCase(Number(l.vatRate)),
    }));

    // Per-line round2 of (net + tax) can drift ±0.01 from the invoice's own
    // grossTotal, because the totals were rounded from the breakdown, not from
    // the lines. Σcharge ≠ Σpay is rejected by the middleware on receipt
    // validation, so absorb the drift on the largest line — the same technique
    // buildItems uses for discounts.
    const grossTotal = round2(Number(invoice.grossTotal));
    const lineSum = round2(chargeItems.reduce((sum, ci) => sum + ci.Amount, 0));
    const drift = round2(grossTotal - lineSum);
    if (drift !== 0 && chargeItems.length > 0) {
      const largest = chargeItems.reduce((max, ci) =>
        ci.Amount > max.Amount ? ci : max,
      );
      largest.Amount = round2(largest.Amount + drift);
      this.logger.debug(
        `Invoice ${invoice.invoiceNumber}: absorbed ${drift} rounding drift on one line so Σcharge = ${grossTotal}`,
      );
    }

    // The receivable as a SEPA pay item: an invoice is settled on account,
    // never with counter cash, and BANK_TRANSFER maps to PAY_SEPA (0x…0008).
    const payItems: FtPayItem[] = [
      {
        Description: `Invoice ${invoice.invoiceNumber}`,
        Amount: round2(Number(invoice.grossTotal)),
        Position: 1,
        ftPayItemCase: payItemCase('BANK_TRANSFER'),
      },
    ];

    await tx.ftReceipt.create({
      data: {
        orderId: invoice.id, // no single order; the document is the subject
        orderNumber: invoice.invoiceNumber,
        invoiceId: invoice.id,
        branchId: invoice.branchId,
        documentType: 'SALE',
        receiptCase: RECEIPT_CASE_INVOICE_B2B,
        chargeItems: JSON.stringify(
          chargeItems.map((ci) => ({
            ...ci,
            ftChargeItemCase: ci.ftChargeItemCase?.toString(),
          })),
        ),
        payItems: JSON.stringify(
          payItems.map((pi) => ({
            ...pi,
            ftPayItemCase: pi.ftPayItemCase.toString(),
          })),
        ),
        totalAmount: round2(Number(invoice.grossTotal)),
        currency: invoice.currency,
        cbReceiptMoment: invoice.issuedAt,
        status: 'PENDING',
        sandbox: cfg.sandbox,
      },
    });

    this.logger.log(
      `FtReceipt B2B invoice created for ${invoice.invoiceNumber} (pending signature)`,
    );
  }

  /**
   * Charge/pay item builder shared by sale and refund. Kept separate so a spec
   * can assert the money invariants without a database.
   *
   * Invariant: Σ charge items === Σ pay items. A tip is folded in as a negative
   * pay item (DSFinV-K "Tip to employee"), a discount as a negative charge item
   * that follows its position with the Discount flag.
   */
  buildItems(order: {
    items: Array<{
      nameSnapshot: string | null;
      quantity: unknown;
      lineTotal: unknown;
      taxRateSnapshot: unknown;
    }>;
    payments: Array<{
      method: string;
      amount: unknown;
      cardFunding?: string | null;
      cardTerminalLines?: string | null;
    }>;
    discountAmount: unknown;
    loyaltyDiscountAmount: unknown;
    tipAmount: unknown;
  }): { chargeItems: FtChargeItem[]; payItems: FtPayItem[] } {
    const discountTotal = round2(
      Number(order.discountAmount ?? 0) +
        Number(order.loyaltyDiscountAmount ?? 0),
    );
    const grossSum = round2(
      order.items.reduce((sum, it) => sum + Number(it.lineTotal), 0),
    );

    // Split the discount over the lines in proportion to their value; put the
    // rounding drift on the largest line so the parts add up exactly.
    const shares = order.items.map(() => 0);
    if (discountTotal > 0 && grossSum > 0) {
      let allocated = 0;
      order.items.forEach((it, idx) => {
        const share = round2((discountTotal * Number(it.lineTotal)) / grossSum);
        shares[idx] = Math.min(share, Number(it.lineTotal));
        allocated = round2(allocated + shares[idx]);
      });
      const drift = round2(discountTotal - allocated);
      if (drift !== 0) {
        let maxIdx = 0;
        order.items.forEach((it, idx) => {
          if (Number(it.lineTotal) > Number(order.items[maxIdx].lineTotal))
            maxIdx = idx;
        });
        shares[maxIdx] = Math.min(
          round2(shares[maxIdx] + drift),
          Number(order.items[maxIdx].lineTotal),
        );
      }
    }

    const chargeItems: FtChargeItem[] = [];
    let position = 0;

    order.items.forEach((item, idx) => {
      const vatRate = Number(item.taxRateSnapshot);
      const desc = (item.nameSnapshot ?? `Item ${idx + 1}`).slice(0, 200);

      if (!GERMAN_VAT_RATES.has(vatRate)) {
        // Wrong article master data cannot be fiscalised; the middleware only
        // says so after a full round trip. Name the article now.
        this.logger.error(
          `Order item "${desc}" carries VAT rate ${vatRate}%, which is not a German rate ` +
            `(valid: ${[...GERMAN_VAT_RATES].sort((a, b) => a - b).join(', ')}%). ` +
            'Fix the article master data — the middleware will reject this receipt.',
        );
      }

      position += 1;
      chargeItems.push({
        Quantity: Number(item.quantity ?? 1),
        Description: desc,
        Amount: round2(Number(item.lineTotal)),
        VATRate: vatRate,
        Position: position,
        ftChargeItemCase: chargeItemCase(vatRate),
      });

      const share = shares[idx] ?? 0;
      if (share > 0) {
        position += 1;
        chargeItems.push({
          Quantity: 1,
          Description: 'Discount',
          Amount: round2(-share),
          VATRate: vatRate,
          Position: position,
          ftChargeItemCase:
            chargeItemCase(vatRate) === undefined
              ? undefined
              : chargeItemCase(vatRate)! | DISCOUNT_FLAG,
        });
      }
    });

    const payItems: FtPayItem[] = order.payments.map((pay, idx) => {
      let slipLines: string[] | null = null;
      if (pay.cardTerminalLines) {
        try {
          const parsed: unknown = JSON.parse(pay.cardTerminalLines);
          if (Array.isArray(parsed)) {
            slipLines = parsed.filter(
              (l): l is string => typeof l === 'string',
            );
          }
        } catch {
          // Malformed JSON: the pay item still books, only without the slip.
          this.logger.warn(
            'cardTerminalLines on a payment is not a JSON string array — printing none',
          );
        }
      }
      return {
        Description: payMethodLabelFor(pay.method, pay.cardFunding),
        Amount: round2(Number(pay.amount)),
        Position: idx + 1,
        ftPayItemCase: payItemCaseFor(pay.method, pay.cardFunding),
        ftPayItemCaseData:
          slipLines && slipLines.length > 0
            ? { cbPayItemLines: slipLines }
            : undefined,
      };
    });

    // Tip to employee is a pay CASE of its own, with a NEGATIVE amount, so the
    // charge total and the pay total stay equal and DSFinV-K maps it to
    // TrinkgeldAN. It is not a flag on another payment method.
    const tip = round2(Number(order.tipAmount ?? 0));
    if (tip > 0) {
      payItems.push({
        Description: 'Tip',
        Amount: round2(-tip),
        Position: payItems.length + 1,
        ftPayItemCase: PAY_TIP,
      });
    }

    // Runtime twin of the Σ-test in the spec: charge and pay sums come from
    // different sources (line totals vs tendered amounts), and a mismatch —
    // from rounding drift or inconsistent checkout data — is only reported by
    // the middleware after a full round trip that then burns retries. Name the
    // imbalance at build time; the receipt still goes to the queue so the
    // operator sees the middleware's own judgement too.
    const chargeSum = round2(
      chargeItems.reduce((sum, ci) => sum + ci.Amount, 0),
    );
    const paySum = round2(payItems.reduce((sum, pi) => sum + pi.Amount, 0));
    if (Math.abs(chargeSum - paySum) > 0.01) {
      this.logger.error(
        `buildItems Σ mismatch: charge items ${chargeSum} vs pay items ${paySum} — ` +
          'the middleware will reject this receipt on receipt validation. ' +
          "Check the order's line totals, discounts and payments for drift.",
      );
    }

    return { chargeItems, payItems };
  }

  // ─── Submission ────────────────────────────────────────────────────────────

  @Cron(CronExpression.EVERY_5_MINUTES)
  async sendPending(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      // Sandbox is per branch now, so the filter cannot be global: select every
      // PENDING row and let each one's own branch decide its environment. The
      // guard below is what keeps a sandbox row from being signed against a
      // live CashBox after a branch switches to production (and vice versa).
      const pending = await this.prisma.ftReceipt.findMany({
        where: { status: 'PENDING' },
        take: BATCH,
        orderBy: { createdAt: 'asc' },
      });
      if (pending.length === 0) return;

      let signable = 0;
      for (const receipt of pending) {
        // Resolve the branch's config first: a disabled branch, or a row whose
        // sandbox flag no longer matches the branch's environment, must not be
        // signed. Leaving it PENDING (not FAILED) keeps it intact for when the
        // operator restores the right configuration.
        const cfg = await this.cfgFor(receipt.branchId);
        if (!cfg.enabled || cfg.sandbox !== receipt.sandbox) continue;
        signable += 1;

        // Atomically claim the row before any HTTP call (updateMany on the
        // still-PENDING condition). A second replica or a concurrent run
        // loses the claim and skips: one receipt is signed at most once.
        const claimed = await this.prisma.ftReceipt.updateMany({
          where: { id: receipt.id, status: 'PENDING' },
          data: { status: 'SIGNING' },
        });
        if (claimed.count === 0) continue;
        try {
          const result = await this.submit(receipt, cfg);
          await this.prisma.ftReceipt.update({
            where: { id: receipt.id },
            data: {
              status: 'SUBMITTED',
              ftReceiptIdentification: result.receiptIdentification || null,
              ftReceiptNumber: result.receiptNumber || null,
              ftReceiptMoment: result.receiptMoment
                ? new Date(result.receiptMoment)
                : null,
              qrCodeData: result.qrCodeData || null,
              tseSerial: result.tseSerial || null,
              transactionNumber: result.transactionNumber || null,
              signatureCounter: result.signatureCounter || null,
              submittedAt: new Date(),
              lastError: null,
            },
          });
          this.logger.debug(
            `Receipt ${receipt.orderNumber} signed: ${result.receiptIdentification || '(no id)'}`,
          );
        } catch (err) {
          await this.onFailure(receipt, err);
        }
      }
      if (signable > 0)
        this.logger.log(
          `Signed pass: ${signable} of ${pending.length} pending receipt(s)`,
        );
    } finally {
      this.sending = false;
    }
  }

  private async onFailure(
    receipt: { id: string; orderNumber: string; retryCount: number },
    err: unknown,
  ): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    const retryCount = (receipt.retryCount ?? 0) + 1;
    // Release the SIGNING claim back to PENDING (or strand as FAILED at the
    // retry limit): without this the claimed row could never be retried.
    if (retryCount >= MAX_RETRIES) {
      await this.prisma.ftReceipt.update({
        where: { id: receipt.id },
        data: {
          status: 'FAILED',
          retryCount,
          lastError: message.slice(0, 1000),
        },
      });
      this.logger.error(
        `Receipt ${receipt.orderNumber} permanently FAILED after ${retryCount} retries: ${message}`,
      );
    } else {
      await this.prisma.ftReceipt.update({
        where: { id: receipt.id },
        data: {
          status: 'PENDING',
          retryCount,
          lastError: message.slice(0, 1000),
        },
      });
      this.logger.warn(
        `Signing receipt ${receipt.orderNumber} failed (retry ${retryCount}/${MAX_RETRIES}): ${message}`,
      );
    }
  }

  /** Signs one stored receipt and returns what the middleware answered. */
  private async submit(
    receipt: {
      id: string;
      orderId: string;
      orderNumber: string;
      receiptCase: bigint;
      chargeItems: string;
      payItems: string;
      totalAmount: Prisma.Decimal;
      cbReceiptMoment: Date;
      documentType: string;
      originalReceiptId: string | null;
    },
    cfg: FtConfig,
  ): Promise<ReceiptFt> {
    const chargeItems: FtChargeItem[] = JSON.parse(receipt.chargeItems).map(
      (ci: Record<string, unknown>) => ({
        ...(ci as unknown as FtChargeItem),
        ftChargeItemCase:
          ci.ftChargeItemCase != null
            ? BigInt(String(ci.ftChargeItemCase))
            : undefined,
      }),
    );
    const payItems: FtPayItem[] = JSON.parse(receipt.payItems).map(
      (pi: Record<string, unknown>) => ({
        ...(pi as unknown as FtPayItem),
        ftPayItemCase: BigInt(String(pi.ftPayItemCase)),
      }),
    );

    const body: Record<string, unknown> = {
      ftCashBoxID: cfg.cashboxId || undefined,
      ftPosSystemId: cfg.posSystemId,
      cbTerminalID: cfg.terminalId,
      cbReceiptReference: receipt.orderNumber,
      cbReceiptMoment: receipt.cbReceiptMoment.toISOString(),
      ftReceiptCase: receipt.receiptCase,
      cbReceiptAmount: round2(Number(receipt.totalAmount)),
      cbChargeItems: chargeItems,
      cbPayItems: payItems,
    };

    if (receipt.documentType === 'REFUND' && receipt.originalReceiptId) {
      const original = await this.prisma.ftReceipt.findUnique({
        where: { id: receipt.originalReceiptId },
        select: { orderNumber: true },
      });
      if (original?.orderNumber) {
        // KassenSichV correction: reference the sale being reversed.
        body.cbPreviousReceiptReference = original.orderNumber;
      }
    }

    const raw = await this.post(body, cfg);
    const data = parseResponse(raw);
    const sigs = normaliseSignatures(data.ftSignatures);

    // 0x4445…0001 = KassenSichV signature (the QR-code content). Its presence
    // is the proof the receipt was signed; a response without it means the
    // middleware did not sign (sandbox without a linked TSE, queue not started,
    // error state).
    const qrSig =
      sigOf(sigs, 0x001n, 'kassensichv') ?? sigOf(sigs, 0x001n, 'qr');
    // A sandbox cashbox has no TSE: the queue accepts and journals the receipt
    // but answers with a single placeholder signature (type "0", caption
    // "S A N D B O X"). Treating that as an error made every successful
    // sandbox receipt look failed and triggered up to MAX_RETRIES duplicate
    // submissions — visible as repeated identical receipts in the portal
    // queue. In sandbox mode the acknowledgement itself is the proof of
    // fiscalisation; production still demands the real 0x…0001 signature.
    const sandboxPlaceholder =
      sigs.length === 1 &&
      sigs[0].ftSignatureType === '0' &&
      // fiskaltrust renders the caption letter-spaced: "S A N D B O X".
      /s\s*a\s*n\s*d\s*b\s*o\s*x/i.test(sigs[0].caption);
    if (cfg.sandbox && sandboxPlaceholder) {
      return {
        qrCodeData: sigs[0].data || 'sandbox-unsigned',
        receiptIdentification:
          data.ftReceiptIdentification ??
          data.ftReceiptJournal?.ftReceiptIdentification ??
          '',
        receiptNumber: (data.ftReceiptJournal?.ftReceiptNumber ??
          data.ftReceiptIdentification ??
          '') as string,
        receiptMoment:
          data.ftReceiptJournal?.ftReceiptMoment ??
          data.ftReceiptMoment ??
          new Date().toISOString(),
        tseSerial: 'sandbox',
        transactionNumber: '',
        signatureCounter: '',
        sandbox: true,
      };
    }
    if (!qrSig || !qrSig.data) {
      throw new Error(
        'fiskaltrust returned no KassenSichV signature. ' +
          `Raw ftSignatures: ${sigs.map((s) => JSON.stringify(s)).join(' | ') || '<none>'}. ` +
          `ftState: ${data.ftState ?? '<none>'}.`,
      );
    }

    const tseSerial =
      sigOf(sigs, 0x023n, 'serial')?.data ?? sigOf(sigs, 0x014n)?.data ?? '';
    const transactionNumber = sigOf(sigs, 0x017n, 'transaction')?.data ?? '';
    const signatureCounter = sigOf(sigs, 0x018n, 'counter')?.data ?? '';

    return {
      qrCodeData: qrSig.data,
      receiptIdentification:
        data.ftReceiptIdentification ??
        data.ftReceiptJournal?.ftReceiptIdentification ??
        '',
      receiptNumber: (data.ftReceiptJournal?.ftReceiptNumber ??
        data.ftReceiptIdentification ??
        '') as string,
      receiptMoment:
        data.ftReceiptJournal?.ftReceiptMoment ??
        data.ftReceiptMoment ??
        new Date().toISOString(),
      tseSerial,
      transactionNumber,
      signatureCounter,
      sandbox: cfg.sandbox,
    };
  }

  /** POSTs a ReceiptRequest to the configured transport and returns raw text. */
  private async post(
    body: Record<string, unknown>,
    cfg: FtConfig,
  ): Promise<string> {
    // Int64 cases travel as unquoted JSON numbers. A replacer that stringifies
    // bigints would emit quoted strings, which fiskaltrust rejects; encode as
    // @n:<digits> placeholders and strip the quotes afterwards.
    const json = JSON.stringify(body, (_k, v) =>
      typeof v === 'bigint' ? `@n:${v.toString()}` : v,
    ).replace(/"@n:(\d+)"/g, '$1');

    const url =
      cfg.mode === 'byodc'
        ? `${cfg.baseUrl}/json/v1/sign`
        : `${cfg.baseUrl}/v2/sign`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (cfg.mode === 'cloud') {
      // Idempotency key: fresh per operation. The body is deterministic per
      // receipt (cbReceiptMoment pinned), so a retry is safe.
      headers['x-operation-id'] = randomUUID();
    }
    if (cfg.cashboxId && cfg.accessToken) {
      // Both routes accept the same headers. The Cloud requires them, and a
      // BYODC / SignatureCloud-DE endpoint rejects /json/v1/sign with
      // 400 "cashboxid not provided" without them — it routes the request
      // to the configured queue via these credentials.
      // Verified live against fiskaltrust.SignatureCloud.DE 1.3 (k3s lab,
      // 2026-11-28): the doc-correct plain names work, the x-prefixed
      // variants and query parameters do NOT.
      headers.cashboxid = cfg.cashboxId;
      headers.accesstoken = cfg.accessToken;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: json,
      signal: AbortSignal.timeout(API_TIMEOUT),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(
        `fiskaltrust POST ${url} failed: ${res.status} ${res.statusText} — ${text.slice(0, 500)}`,
      );
    }
    return text;
  }

  // ─── Read back for receipt printing ────────────────────────────────────────

  /**
   * Requeues one FAILED receipt for signing. See the myDATA twin for the
   * rationale: a failed transmission never excuses a missing fiscal record.
   * Only FAILED rows can be requeued — a row stranded in SIGNING needs
   * operator recovery instead (it may already have been signed remotely).
   */
  /**
   * Operator requeue for stranded receipts.
   *
   * FAILED: a receipt that exhausted its retries gets a fresh run (retryCount
   * back to 0). PENDING rows are retried anyway and SUBMITTED rows must never
   * be sent twice.
   *
   * SIGNING (force=true): a crash between the PENDING→SIGNING claim and the
   * result update strands the row forever — no worker selects SIGNING, no
   * timeout sweep exists. Re-signing an unknown state is risky (the timed-out
   * request may still have signed remotely), so this path is
   * operator-explicit (force), logged loudly, and only reachable by hand.
   */
  async requeueFailed(
    receiptId: string,
    force = false,
  ): Promise<{ requeued: boolean; force?: boolean }> {
    const result = await this.prisma.ftReceipt.updateMany({
      where: { id: receiptId, status: 'FAILED' },
      data: { status: 'PENDING', retryCount: 0 },
    });
    if (result.count > 0) {
      this.logger.log(
        `Receipt ${receiptId} requeued for signing after failure`,
      );
      return { requeued: true };
    }

    if (force) {
      const claimed = await this.prisma.ftReceipt.updateMany({
        where: { id: receiptId, status: 'SIGNING' },
        data: { status: 'PENDING', retryCount: 0 },
      });
      if (claimed.count > 0) {
        this.logger.warn(
          `Receipt ${receiptId} requeued from SIGNING by operator override — ` +
            'if the original signing attempt completed remotely, this produces ' +
            'a DUPLICATE TSE signature; check the fiskaltrust portal queue.',
        );
        return { requeued: true, force: true };
      }
    }

    throw new BadRequestException(
      `Receipt ${receiptId} is not in state FAILED${force ? ' or SIGNING' : ''} — nothing to requeue`,
    );
  }

  async getReceiptData(orderId: string): Promise<ReceiptFt | null> {
    const row = await this.prisma.ftReceipt.findFirst({
      where: { orderId, status: 'SUBMITTED', documentType: 'SALE' },
      orderBy: { createdAt: 'desc' },
    });
    if (!row || !row.qrCodeData) return null;
    // The row carries its own branch; a submitted receipt is returned even if
    // the branch was disabled after signing, because the printed QR must still
    // reproduce what the TSE actually signed.

    return {
      qrCodeData: row.qrCodeData,
      receiptIdentification: row.ftReceiptIdentification ?? '',
      receiptNumber: row.ftReceiptNumber ?? '',
      receiptMoment: row.ftReceiptMoment?.toISOString() ?? '',
      tseSerial: row.tseSerial ?? '',
      transactionNumber: row.transactionNumber ?? '',
      signatureCounter: row.signatureCounter ?? '',
      sandbox: row.sandbox,
    };
  }

  /**
   * Marks an unpaid/unwanted receipt as cancelled. KassenSichV has no in-place
   * void for a paid sale — that is a REFUND row — so this only applies to a
   * receipt that must never have counted (a mistake before payment). Kept for
   * completeness; callers must not use it on a paid sale.
   */
  async cancelReceipt(orderId: string): Promise<void> {
    const row = await this.prisma.ftReceipt.findFirst({
      where: { orderId, documentType: 'SALE', status: 'PENDING' },
      select: { id: true, branchId: true },
    });
    if (!row) return;
    const cfg = await this.cfgFor(row.branchId);
    if (!cfg.enabled) return;
    // Re-case the pending row as a cancellation before it is ever signed.
    await this.prisma.ftReceipt.update({
      where: { id: row.id },
      data: {
        receiptCase: RECEIPT_CASE_CANCEL,
        lastError: 'cancelled before signing',
      },
    });
  }

  async stats(branchId?: string) {
    const where = branchId ? { branchId } : {};
    const [total, submitted, pending, failed] = await Promise.all([
      this.prisma.ftReceipt.count({ where }),
      this.prisma.ftReceipt.count({ where: { ...where, status: 'SUBMITTED' } }),
      this.prisma.ftReceipt.count({ where: { ...where, status: 'PENDING' } }),
      this.prisma.ftReceipt.count({ where: { ...where, status: 'FAILED' } }),
    ]);
    const cfg = await this.cfgFor(branchId);
    return {
      total,
      submitted,
      pending,
      failed,
      mode: cfg.mode,
      sandbox: cfg.sandbox,
      enabled: cfg.enabled,
      source: cfg.source,
    };
  }
}
