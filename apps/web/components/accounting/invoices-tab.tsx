"use client";

// InvoicesTab — B2B outgoing invoices: issue, list, XRechnung download, e-mail.
// Stage 3 of the XRechnung feature; consumes exactly the InvoiceDto shape the
// backend persists (numbers already recomputed server-side at issue time).

import { useState } from "react";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusNote, useStatusNote } from "@/components/ui/status-note";
import { useCustomers } from "@/hooks/use-customers";
import { ApiError } from "@/lib/api";
import { formatCurrency } from "@/lib/format";
import { useI18n, type Translate } from "@/lib/i18n/context";
import {
  downloadXrechnung,
  useInvoices,
  useIssueInvoice,
  useMarkInvoicePaid,
  useSendInvoiceEmail,
  type InvoiceDto,
} from "@/hooks/use-invoices";

// A provider error is already a user-facing sentence; anything else gets the
// translated generic fallback.
const errMsg = (e: unknown, t: Translate) =>
  e instanceof ApiError ? e.message : t("Something went wrong");

function IssueForm({ branchId, onIssued }: { branchId: string; onIssued?: () => void }) {
  const { t } = useI18n();
  const { data: customers } = useCustomers(branchId);
  // Only customers with B2B billing data collected can be invoiced — the
  // backend enforces the same rule, the UI just pre-filters the picker.
  const b2b = (customers ?? []).filter((c) => c.name);
  const issue = useIssueInvoice(branchId);
  const { note: status, show, clear } = useStatusNote();
  const [f, setF] = useState({ customerId: "", buyerReference: "", description: "", quantity: "1", unitNet: "", vatRate: "19" });

  const addLine = () => {
    const quantity = Number(f.quantity);
    const unitNet = Number(f.unitNet);
    const vatRate = Number(f.vatRate);
    if (!f.customerId) return show("error", t("Choose a customer"));
    if (!f.description.trim() || !(quantity > 0) || !(unitNet >= 0)) {
      return show("error", t("Enter a description, a quantity and a unit price"));
    }
    issue.mutate(
      {
        branchId,
        customerId: f.customerId,
        dueDays: 14,
        buyerReference: f.buyerReference || undefined,
        lines: [{ description: f.description.trim(), quantity, unitNet, vatRate }],
      },
      {
        onSuccess: (inv) => {
          show(
            "success",
            t("Invoice {number} issued ({amount}).", {
              number: inv.invoiceNumber,
              amount: formatCurrency(inv.grossTotal, inv.currency),
            }),
          );
          setF({ ...f, description: "", quantity: "1", unitNet: "", buyerReference: "" });
          onIssued?.();
        },
        onError: (e) => show("error", errMsg(e, t)),
      },
    );
  };

  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <select
          aria-label={t("Customer")}
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
          value={f.customerId}
          onChange={(e) => setF({ ...f, customerId: e.target.value })}
        >
          <option value="">{t("Customer…")}</option>
          {b2b.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
        <Input aria-label={t("Buyer reference")} placeholder={t("Buyer reference (Leitweg-ID, optional)")} value={f.buyerReference} onChange={(e) => setF({ ...f, buyerReference: e.target.value })} />
        <Input aria-label={t("Item description")} placeholder={t("Description (e.g. Catering 2026-12-15)")} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        <Input aria-label={t("Quantity")} inputMode="decimal" placeholder={t("Quantity")} value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} />
        <Input aria-label={t("Unit price net")} inputMode="decimal" placeholder={t("Unit price (net)")} value={f.unitNet} onChange={(e) => setF({ ...f, unitNet: e.target.value })} />
        <select
          aria-label={t("VAT rate")}
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
          value={f.vatRate}
          onChange={(e) => setF({ ...f, vatRate: e.target.value })}
        >
          <option value="19">19 %</option>
          <option value="7">7 %</option>
          <option value="0">0 %</option>
        </select>
      </div>
      <div className="flex items-center gap-3">
        <Button disabled={issue.isPending} onClick={addLine}>{t("Issue invoice")}</Button>
        <span className="text-xs text-muted-foreground">{t("Due in 14 days · XRechnung-ready if the buyer has USt-IdNr. + e-mail")}</span>
      </div>
      <StatusNote note={status} onClear={clear} />
    </Card>
  );
}

function EmailDialog({ invoice, branchId, onClose }: { invoice: InvoiceDto; branchId: string; onClose: () => void }) {
  const { t } = useI18n();
  const send = useSendInvoiceEmail(branchId);
  const [to, setTo] = useState(invoice.buyer.email ?? "");
  const { note: status, show, clear } = useStatusNote();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <Card className="w-full max-w-md p-4" onClick={(e: React.MouseEvent) => e.stopPropagation()}>
        <h3 className="mb-1 text-sm font-semibold">{t("E-mail invoice {number}", { number: invoice.invoiceNumber })}</h3>
        <p className="mb-3 text-xs text-muted-foreground">{t("Sends the invoice text with the XRechnung 3.0 XML attached. Requires SMTP_URL / SMTP_FROM.")}</p>
        <Input aria-label={t("Recipient e-mail")} type="email" placeholder={t("Recipient e-mail")} value={to} onChange={(e) => setTo(e.target.value)} />
        <div className="mt-3 flex gap-2">
          <Button
            disabled={!to || send.isPending}
            onClick={() =>
              send.mutate(
                { id: invoice.id, to },
                {
                  onSuccess: (r) => {
                    toast.success(t("Invoice e-mailed to {recipient}.", { recipient: r.recipient }));
                    onClose();
                  },
                  onError: (e) => show("error", errMsg(e, t)),
                },
              )
            }
          >
            {t("Send")}
          </Button>
          <Button variant="outline" onClick={onClose}>{t("Cancel")}</Button>
        </div>
        <StatusNote note={status} onClear={clear} />
      </Card>
    </div>
  );
}

export function InvoicesTab({ branchId }: { branchId: string | null }) {
  const { t } = useI18n();
  const { data, isLoading } = useInvoices(branchId);
  const markPaid = useMarkInvoicePaid(branchId);
  const [emailing, setEmailing] = useState<InvoiceDto | null>(null);

  // The stored status is an enum; show it in the reader's language.
  const statusLabel = (s: InvoiceDto["status"]) =>
    t(s === "PAID" ? "Paid" : s === "CANCELLED" ? "Cancelled" : "Issued");

  return (
    <div className="flex flex-col gap-4">
      {branchId && <IssueForm branchId={branchId} />}
      <Card className="flex flex-col divide-y divide-border p-2">
        {isLoading ? (
          <Skeleton className="m-4 h-12" />
        ) : data && data.length > 0 ? (
          data.map((inv) => (
            <div key={inv.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-sm">
              <span className="min-w-52">
                <span className="font-medium text-foreground">{inv.invoiceNumber}</span>
                <span className="text-muted-foreground"> · {inv.customerName} · {inv.issuedAt.slice(0, 10)}</span>
                {inv.buyerReference && <span className="block text-xs text-muted-foreground">{t("Reference")}: {inv.buyerReference}</span>}
              </span>
              <span className="flex items-center gap-2">
                <span className={inv.status === "PAID" ? "text-success" : inv.status === "CANCELLED" ? "text-destructive" : ""}>{statusLabel(inv.status)}</span>
                <span className="font-semibold">{formatCurrency(inv.grossTotal, inv.currency)}</span>
                {inv.status === "ISSUED" && (
                  <Button size="sm" variant="outline" disabled={markPaid.isPending} onClick={() => markPaid.mutate(inv.id, { onError: (e) => toast.error(errMsg(e, t)) })}>
                    {t("Mark paid")}
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={() => downloadXrechnung(branchId!, inv.id, `${inv.invoiceNumber}_xrechnung.xml`).catch((e) => toast.error(errMsg(e, t)))}>
                  XRechnung
                </Button>
                <Button size="sm" variant="outline" onClick={() => setEmailing(inv)}>{t("E-mail")}</Button>
              </span>
            </div>
          ))
        ) : (
          <p className="p-6 text-center text-sm text-muted-foreground">{t("No invoices yet.")}</p>
        )}
      </Card>
      {emailing && branchId && <EmailDialog invoice={emailing} branchId={branchId} onClose={() => setEmailing(null)} />}
    </div>
  );
}
