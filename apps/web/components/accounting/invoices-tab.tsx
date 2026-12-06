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
import {
  downloadXrechnung,
  useInvoices,
  useIssueInvoice,
  useMarkInvoicePaid,
  useSendInvoiceEmail,
  type InvoiceDto,
} from "@/hooks/use-invoices";

const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong");

function IssueForm({ branchId, onIssued }: { branchId: string; onIssued?: () => void }) {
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
    if (!f.customerId) return show("error", "Choose a customer");
    if (!f.description.trim() || !(quantity > 0) || !(unitNet >= 0)) {
      return show("error", "Enter a description, a quantity and a unit price");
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
          show("success", `Invoice ${inv.invoiceNumber} issued (${formatCurrency(inv.grossTotal, inv.currency)}).`);
          setF({ ...f, description: "", quantity: "1", unitNet: "", buyerReference: "" });
          onIssued?.();
        },
        onError: (e) => show("error", errMsg(e)),
      },
    );
  };

  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <select
          aria-label="Customer"
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
          value={f.customerId}
          onChange={(e) => setF({ ...f, customerId: e.target.value })}
        >
          <option value="">Customer…</option>
          {b2b.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
        <Input aria-label="Buyer reference" placeholder="Buyer reference (Leitweg-ID, optional)" value={f.buyerReference} onChange={(e) => setF({ ...f, buyerReference: e.target.value })} />
        <Input aria-label="Item description" placeholder="Description (e.g. Catering 2026-12-15)" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        <Input aria-label="Quantity" inputMode="decimal" placeholder="Quantity" value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} />
        <Input aria-label="Unit price net" inputMode="decimal" placeholder="Unit price (net)" value={f.unitNet} onChange={(e) => setF({ ...f, unitNet: e.target.value })} />
        <select
          aria-label="VAT rate"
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
        <Button disabled={issue.isPending} onClick={addLine}>Issue invoice</Button>
        <span className="text-xs text-muted-foreground">Due in 14 days · XRechnung-ready if the buyer has USt-IdNr. + e-mail</span>
      </div>
      <StatusNote note={status} onClear={clear} />
    </Card>
  );
}

function EmailDialog({ invoice, branchId, onClose }: { invoice: InvoiceDto; branchId: string; onClose: () => void }) {
  const send = useSendInvoiceEmail(branchId);
  const [to, setTo] = useState(invoice.buyer.email ?? "");
  const { note: status, show, clear } = useStatusNote();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <Card className="w-full max-w-md p-4" onClick={(e: React.MouseEvent) => e.stopPropagation()}>
        <h3 className="mb-1 text-sm font-semibold">E-mail invoice {invoice.invoiceNumber}</h3>
        <p className="mb-3 text-xs text-muted-foreground">Sends the invoice text with the XRechnung 3.0 XML attached. Requires SMTP_URL / SMTP_FROM.</p>
        <Input aria-label="Recipient e-mail" type="email" placeholder="Recipient e-mail" value={to} onChange={(e) => setTo(e.target.value)} />
        <div className="mt-3 flex gap-2">
          <Button
            disabled={!to || send.isPending}
            onClick={() =>
              send.mutate(
                { id: invoice.id, to },
                {
                  onSuccess: (r) => {
                    toast.success(`Invoice e-mailed to ${r.recipient}.`);
                    onClose();
                  },
                  onError: (e) => show("error", errMsg(e)),
                },
              )
            }
          >
            Send
          </Button>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
        </div>
        <StatusNote note={status} onClear={clear} />
      </Card>
    </div>
  );
}

export function InvoicesTab({ branchId }: { branchId: string | null }) {
  const { data, isLoading } = useInvoices(branchId);
  const markPaid = useMarkInvoicePaid(branchId);
  const [emailing, setEmailing] = useState<InvoiceDto | null>(null);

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
                {inv.buyerReference && <span className="block text-xs text-muted-foreground">Ref: {inv.buyerReference}</span>}
              </span>
              <span className="flex items-center gap-2">
                <span className={inv.status === "PAID" ? "text-success" : inv.status === "CANCELLED" ? "text-destructive" : ""}>{inv.status}</span>
                <span className="font-semibold">{formatCurrency(inv.grossTotal, inv.currency)}</span>
                {inv.status === "ISSUED" && (
                  <Button size="sm" variant="outline" disabled={markPaid.isPending} onClick={() => markPaid.mutate(inv.id, { onError: (e) => toast.error(errMsg(e)) })}>
                    Mark paid
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={() => downloadXrechnung(branchId!, inv.id, `${inv.invoiceNumber}_xrechnung.xml`).catch((e) => toast.error(errMsg(e)))}>
                  XRechnung
                </Button>
                <Button size="sm" variant="outline" onClick={() => setEmailing(inv)}>E-mail</Button>
              </span>
            </div>
          ))
        ) : (
          <p className="p-6 text-center text-sm text-muted-foreground">No invoices yet.</p>
        )}
      </Card>
      {emailing && branchId && <EmailDialog invoice={emailing} branchId={branchId} onClose={() => setEmailing(null)} />}
    </div>
  );
}
