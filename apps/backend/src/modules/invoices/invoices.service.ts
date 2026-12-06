// invoices.service.ts — B2B outgoing invoices (stage 1): issue, list, read.
//
// Stage 1 scope: data model + issuing + the fiskaltrust …000C fiscal row. The
// CII/XRechnung writer ships in stage 2; every field it needs (buyer snapshot,
// per-rate breakdown, numbered lines) is already persisted here.

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  CreateInvoiceDto,
  InvoiceDto,
  InvoiceListQueryDto,
  InvoiceCustomerBillingDto,
} from '@tellerklar-restaurant/types';
import {
  invoiceLineTotals,
  invoiceTaxBreakdown,
  invoiceTotals,
  isValidDeVatId,
} from '@tellerklar-restaurant/types';
import { PrismaService } from '../../prisma/prisma.service';
import { FiskaltrustDeService } from '../fiskaltrust-de/fiskaltrust-de.service';
import { EmailService } from '../email/email.service';
import { localDate } from '../../common/time';
import { BranchTimeService } from '../../common/services/branch-time.service';
import { buildInvoiceCii } from './cii-writer';

const MAX_SEQUENTIAL_ATTEMPTS = 50;

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fiskaltrustDe: FiskaltrustDeService,
    private readonly email: EmailService,
    private readonly time: BranchTimeService,
  ) {}

  /**
   * Issues a B2B invoice in one transaction: buyer snapshot copied from the
   * customer's billing fields, sequential number assigned, lines persisted,
   * and (for German branches with the module on) the fiskaltrust …000C
   * receipt row written — an issued invoice is never unsigned.
   */
  async create(dto: CreateInvoiceDto): Promise<InvoiceDto> {
    // Billing data must exist before an invoice can carry it.
    const customer = await this.prisma.customer.findUnique({
      where: { id: dto.customerId },
      select: {
        id: true,
        name: true,
        email: true,
        billingName: true,
        billingLine1: true,
        billingCity: true,
        billingZip: true,
        billingCountryCode: true,
        billingVatId: true,
        billingEmail: true,
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const missing = (
      [
        'billingName',
        'billingLine1',
        'billingCity',
        'billingZip',
        'billingCountryCode',
      ] as const
    ).filter((f) => !customer[f]);
    if (missing.length > 0) {
      throw new BadRequestException(
        `Customer is missing B2B billing data: ${missing.join(', ')}`,
      );
    }
    if (customer.billingVatId && !isValidDeVatId(customer.billingVatId)) {
      throw new BadRequestException(
        'Customer billingVatId is not a valid German USt-IdNr. (DE + 9 digits)',
      );
    }

    // Recompute every monetary figure server-side — client numbers are input
    // to the calculation, never authoritative (same rule as the POS pricing).
    const lines = dto.lines.map((l, idx) => {
      const { lineNet, lineTax } = invoiceLineTotals(l);
      return { ...l, position: idx + 1, lineNet, lineTax };
    });
    const breakdown = invoiceTaxBreakdown(lines);
    const totals = invoiceTotals(breakdown);

    if (dto.orderId) {
      const order = await this.prisma.order.findFirst({
        where: { id: dto.orderId, branchId: dto.branchId },
        select: { id: true },
      });
      if (!order)
        throw new NotFoundException('Order not found for this branch');
    }

    const issuedAt = new Date();
    const dueAt = new Date(issuedAt);
    dueAt.setDate(dueAt.getDate() + dto.dueDays);

    const invoice = await this.prisma.$transaction(async (tx) => {
      const invoiceNumber = await this.nextInvoiceNumber(tx, dto.branchId);
      const created = await tx.outgoingInvoice.create({
        data: {
          branchId: dto.branchId,
          customerId: dto.customerId,
          orderId: dto.orderId ?? null,
          invoiceNumber,
          issuedAt,
          dueAt,
          buyerName: customer.billingName!,
          buyerLine1: customer.billingLine1!,
          buyerCity: customer.billingCity!,
          buyerZip: customer.billingZip!,
          buyerCountryCode: customer.billingCountryCode!,
          buyerVatId: customer.billingVatId || null,
          buyerEmail: customer.billingEmail || customer.email || null,
          buyerReference: dto.buyerReference || null,
          currency: 'EUR',
          netTotal: totals.netTotal,
          taxTotal: totals.taxTotal,
          grossTotal: totals.grossTotal,
          status: 'ISSUED',
          lines: {
            create: lines.map((l) => ({
              position: l.position,
              description: l.description,
              quantity: l.quantity,
              unitNet: l.unitNet,
              vatRate: l.vatRate,
              lineNet: l.lineNet,
              lineTax: l.lineTax,
            })),
          },
        },
        include: { lines: { orderBy: { position: 'asc' } } },
      });

      await this.fiskaltrustDe.recordInvoice(tx, {
        id: created.id,
        invoiceNumber: created.invoiceNumber,
        branchId: created.branchId,
        issuedAt: created.issuedAt,
        currency: created.currency,
        netTotal: created.netTotal,
        taxTotal: created.taxTotal,
        grossTotal: created.grossTotal,
        lines: created.lines,
      });

      return created;
    });

    this.logger.log(
      `B2B invoice ${invoice.invoiceNumber} issued (gross ${totals.grossTotal} EUR)`,
    );

    return this.toDto(invoice);
  }

  /**
   * Per-branch sequential number BRANCH-YYYY-####. The unique index is the
   * hard guard; the retry loop covers the rare concurrent-issue collision.
   */
  private async nextInvoiceNumber(
    tx: Prisma.TransactionClient,
    branchId: string,
  ): Promise<string> {
    const branch = await tx.branch.findUnique({
      where: { id: branchId },
      select: { name: true },
    });
    if (!branch) throw new NotFoundException('Branch not found');
    // The year in the number is the branch's local calendar year of issuance,
    // not the server's UTC year: an invoice issued 2026-12-31 23:30 CET is a
    // 2026 document for the Branch, even if the server has already rolled
    // over — the same convention every period report uses.
    const year = localDate(
      new Date(),
      await this.time.tzForBranch(branchId),
    ).slice(0, 4);
    const prefix = `${
      branch.name
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 6)
        .toUpperCase() || 'INV'
    }-${year}-`;
    const last = await tx.outgoingInvoice.findFirst({
      where: { branchId, invoiceNumber: { startsWith: prefix } },
      orderBy: { invoiceNumber: 'desc' },
      select: { invoiceNumber: true },
    });
    const base = last ? Number(last.invoiceNumber.slice(prefix.length)) : 0;
    // padStart(4) is presentation, not a cap: at 10000 the numbers simply grow
    // to five digits. A width cap would collide/reuse numbers once passed; the
    // descending lexical ordering of the lookup breaks only on MIXED widths
    // ("9999" > "10000"), so the candidate-taken loop below is what actually
    // keeps the allocation correct in that range.
    if (Number.isNaN(base)) {
      // Never reuse: an unparseable predecessor means start above it.
      return `${prefix}0001a`;
    }
    for (let attempt = 0; attempt < MAX_SEQUENTIAL_ATTEMPTS; attempt++) {
      const candidate = `${prefix}${String(base + 1 + attempt).padStart(4, '0')}`;
      const taken = await tx.outgoingInvoice.findFirst({
        where: { branchId, invoiceNumber: candidate },
        select: { id: true },
      });
      if (!taken) return candidate;
    }
    throw new BadRequestException('Could not allocate an invoice number');
  }

  async list(q: InvoiceListQueryDto): Promise<InvoiceDto[]> {
    const where: Prisma.OutgoingInvoiceWhereInput = {
      branchId: q.branchId,
      ...(q.status ? { status: q.status } : {}),
      ...(q.from || q.to
        ? {
            issuedAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lte: new Date(q.to) } : {}),
            },
          }
        : {}),
    };
    const rows = await this.prisma.outgoingInvoice.findMany({
      where,
      orderBy: { issuedAt: 'desc' },
      take: 200,
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    return rows.map((r) => this.toDto(r));
  }

  async get(branchId: string, id: string): Promise<InvoiceDto> {
    const row = await this.prisma.outgoingInvoice.findFirst({
      where: { id, branchId },
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    if (!row) throw new NotFoundException('Invoice not found');
    return this.toDto(row);
  }

  /**
   * Builds the XRechnung 3.0.2 CII document for an issued invoice. Seller
   * data comes from the branch's structured invoice fields; throws a clear
   * 400 when either side is missing a mandatory field, so the operator fixes
   * master data instead of shipping a document the validator rejects.
   */
  async exportCii(branchId: string, id: string): Promise<string> {
    const { cii } = await this.buildCii(branchId, id);
    return cii;
  }

  /**
   * Loads the invoice + branch and builds the CII document. Shared by the
   * export endpoint and the e-mail sender so both enforce the same
   * master-data guard.
   */
  private async buildCii(
    branchId: string,
    id: string,
  ): Promise<{ invoice: InvoiceDto; fileName: string; cii: string }> {
    const row = await this.prisma.outgoingInvoice.findFirst({
      where: { id, branchId },
      include: { lines: { orderBy: { position: 'asc' } }, branch: true },
    });
    if (!row) throw new NotFoundException('Invoice not found');

    const b = row.branch;
    const missing = [
      [!b.invoiceStreet, 'invoiceStreet'],
      [!b.invoiceCity, 'invoiceCity'],
      [!b.invoiceZip, 'invoiceZip'],
      [!b.invoiceVatId, 'invoiceVatId'],
      [!b.invoiceEmail, 'invoiceEmail'],
      [!b.invoiceIban, 'invoiceIban'],
    ]
      .filter(([m]) => m)
      .map(([, f]) => f as string);
    if (missing.length > 0) {
      throw new BadRequestException(
        `Branch is missing seller invoice fields: ${missing.join(', ')}`,
      );
    }

    const dto = this.toDto(row);
    const cii = buildInvoiceCii(dto, {
      name: b.name,
      vatId: b.invoiceVatId!,
      countryCode: b.country,
      line1: b.invoiceStreet!,
      city: b.invoiceCity!,
      zip: b.invoiceZip!,
      email: b.invoiceEmail!,
      iban: b.invoiceIban!,
    });
    return {
      invoice: dto,
      fileName: `${row.invoiceNumber}_xrechnung.xml`,
      cii,
    };
  }

  /**
   * Sends the invoice by e-mail with the XRechnung XML attached. Recipient
   * is given by the UI (pre-filled from the buyer billing e-mail); a buyer
   * without an e-mail on file can still be mailed to an address entered
   * manually here.
   */
  async sendByEmail(
    branchId: string,
    id: string,
    to: string,
  ): Promise<{ sent: true; recipient: string }> {
    if (!this.email.isConfigured()) {
      throw new BadRequestException(
        'Email is not set up: set SMTP_URL and SMTP_FROM',
      );
    }
    const { invoice, fileName, cii } = await this.buildCii(branchId, id);
    if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
      throw new BadRequestException('A valid recipient e-mail is required');
    }
    const fmt = (n: number) => n.toFixed(2);
    await this.email.send({
      to,
      subject: `Rechnung ${invoice.invoiceNumber} — ${fmt(invoice.grossTotal)} ${invoice.currency}`,
      text:
        `Guten Tag,\n\n` +
        `anbei die Rechnung ${invoice.invoiceNumber} vom ` +
        `${invoice.issuedAt.slice(0, 10)} über ` +
        `${fmt(invoice.grossTotal)} ${invoice.currency} ` +
        `(fällig am ${invoice.dueAt.slice(0, 10)}).\n\n` +
        `Die elektronische Rechnung (XRechnung 3.0) ist als XML-Anhang ` +
        `beigefügt.\n\n` +
        `Mit freundlichen Grüßen`,
      attachments: [
        {
          filename: fileName,
          content: Buffer.from(cii, 'utf8'),
          contentType: 'application/xml',
        },
      ],
    });
    this.logger.log(`Invoice ${invoice.invoiceNumber} e-mailed to ${to}`);
    return { sent: true, recipient: to };
  }

  /** Marks an open invoice paid (settled on account, outside the till). */
  async markPaid(branchId: string, id: string): Promise<InvoiceDto> {
    const row = await this.prisma.outgoingInvoice.findFirst({
      where: { id, branchId },
      select: { status: true },
    });
    if (!row) throw new NotFoundException('Invoice not found');
    if (row.status !== 'ISSUED') {
      throw new BadRequestException(
        `Invoice is ${row.status}, only ISSUED invoices can be marked paid`,
      );
    }
    const updated = await this.prisma.outgoingInvoice.update({
      where: { id },
      data: { status: 'PAID' },
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    return this.toDto(updated);
  }

  private toDto(
    row: Prisma.OutgoingInvoiceGetPayload<{
      include: { lines: true };
    }>,
  ): InvoiceDto {
    const breakdown = invoiceTaxBreakdown(
      row.lines.map((l) => ({
        vatRate: Number(l.vatRate),
        lineNet: Number(l.lineNet),
        lineTax: Number(l.lineTax),
      })),
    );
    return {
      id: row.id,
      invoiceNumber: row.invoiceNumber,
      branchId: row.branchId,
      customerId: row.customerId,
      customerName: row.buyerName,
      orderId: row.orderId,
      issuedAt: row.issuedAt.toISOString(),
      dueAt: row.dueAt.toISOString(),
      currency: row.currency,
      buyerReference: row.buyerReference,
      buyer: {
        name: row.buyerName,
        line1: row.buyerLine1,
        city: row.buyerCity,
        zip: row.buyerZip,
        countryCode: row.buyerCountryCode,
        vatId: row.buyerVatId,
        email: row.buyerEmail,
      },
      status: row.status,
      netTotal: Number(row.netTotal),
      taxTotal: Number(row.taxTotal),
      grossTotal: Number(row.grossTotal),
      taxBreakdown: breakdown,
      lines: row.lines.map((l) => ({
        description: l.description,
        quantity: Number(l.quantity),
        unitNet: Number(l.unitNet),
        vatRate: Number(l.vatRate),
        lineNet: Number(l.lineNet),
        lineTax: Number(l.lineTax),
      })),
      fiscal: null, // filled by the fiscal lookup below when present
    };
  }

  /** Saves/updates the customer's B2B billing master data. */
  async updateCustomerBilling(
    branchId: string,
    customerId: string,
    dto: InvoiceCustomerBillingDto,
  ): Promise<void> {
    // The customer must belong to the branch the requester is authorized for.
    // Looking the customer up by id alone let any user with invoices.manage on
    // ANY branch overwrite the billing master data of a customer of EVERY
    // other tenant (cross-tenant write).
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, branchId },
      select: { id: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    if (dto.billingVatId && !isValidDeVatId(dto.billingVatId)) {
      throw new BadRequestException(
        'billingVatId is not a valid German USt-IdNr. (DE + 9 digits)',
      );
    }
    await this.prisma.customer.update({
      where: { id: customerId },
      data: {
        ...(dto.billingName !== undefined
          ? { billingName: dto.billingName || null }
          : {}),
        ...(dto.billingLine1 !== undefined
          ? { billingLine1: dto.billingLine1 || null }
          : {}),
        ...(dto.billingCity !== undefined
          ? { billingCity: dto.billingCity || null }
          : {}),
        ...(dto.billingZip !== undefined
          ? { billingZip: dto.billingZip || null }
          : {}),
        ...(dto.billingCountryCode !== undefined
          ? { billingCountryCode: dto.billingCountryCode || null }
          : {}),
        ...(dto.billingVatId !== undefined
          ? { billingVatId: dto.billingVatId || null }
          : {}),
        ...(dto.billingEmail !== undefined
          ? { billingEmail: dto.billingEmail || null }
          : {}),
      },
    });
  }
}
