"use client";

import { uuid } from "@/lib/uuid";
import { useStaffFormat } from "@/hooks/use-staff-format";
import { useI18n } from "@/lib/i18n/context";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusNote, useStatusNote } from "@/components/ui/status-note";
import { usePettyCash, usePettyCashActions } from "@/hooks/use-accounting";
import { ApiError } from "@/lib/api";

const errMsg = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);
// One key per attempt: a double tap or a retry sends the same key and posts once. A new key is made after success.
const newKey = () => uuid();
// Staff in de/es/fr/it/pt type a comma as the decimal separator. Normalise it
// before every parse — Number("10,50") is NaN, which silently rejected valid
// input. Returns null for anything that is not a plain amount with at most two
// decimals, so the caller can show its own error message.
const parseAmount = (raw: string): number | null => {
  const s = raw.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

export function PettyCashTab({ branchId }: { branchId: string | null }) {
  const fmt = useStaffFormat();
  const { t } = useI18n();
  const { data, isLoading, error } = usePettyCash(branchId);
  const { topup, voucher, count } = usePettyCashActions(branchId);
  const { note, show, clear } = useStatusNote();
  const [top, setTop] = useState({ amount: "", note: "", key: newKey() });
  const [v, setV] = useState({ amount: "", category: "", payee: "", receiptRef: "", note: "", key: newKey() });
  const [c, setC] = useState({ counted: "", note: "", key: newKey() });
  const balance = Number(data?.balance ?? 0);
  const countedAmount = parseAmount(c.counted);
  const diff = countedAmount === null ? null : Math.round(countedAmount * 100 - balance * 100) / 100;
  const valid = (s: string) => (parseAmount(s) ?? 0) > 0;

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-wrap items-end justify-between gap-3 p-4">
        <div>
          <p className="text-xs uppercase tracking-wide text-muted-foreground">{t("In the petty cash box")}</p>
          {isLoading ? (
            <Skeleton className="mt-1 h-9 w-40" />
          ) : (
            <p className="text-3xl font-semibold tabular-nums text-foreground">{fmt.currency(balance)}</p>
          )}
        </div>
        <StatusNote note={note} onClear={clear} />
      </Card>

      <div className="grid gap-4 lg:grid-cols-3">
        <form
          className="flex flex-col gap-2 rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid(top.amount)) return show("error", t("Enter an amount with at most two decimals"));
            const topAmount = parseAmount(top.amount)!;
            topup.mutate(
              { amount: topAmount, note: top.note || undefined, clientRequestId: top.key },
              {
                onSuccess: () => {
                  show("success", t("Added {currency} to the box.", { currency: fmt.currency(topAmount) }));
                  setTop({ amount: "", note: "", key: newKey() });
                },
                onError: (err) => show("error", errMsg(err, t("Something went wrong"))),
              },
            );
          }}
        >
          <h3 className="text-sm font-medium text-foreground">{t("Top up")}</h3>
          <Input aria-label={t("Top-up amount")} inputMode="decimal" placeholder={t("Amount")} value={top.amount} onChange={(e) => setTop({ ...top, amount: e.target.value })} />
          <Input aria-label={t("Top-up note")} placeholder={t("Note (who gave it)")} value={top.note} onChange={(e) => setTop({ ...top, note: e.target.value })} />
          <Button type="submit" disabled={topup.isPending}>{t("Add to box")}</Button>
        </form>

        <form
          className="flex flex-col gap-2 rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid(v.amount) || !v.category.trim()) return show("error", t("Enter an amount and a category"));
            const voucherAmount = parseAmount(v.amount)!;
            voucher.mutate(
              {
                amount: voucherAmount,
                category: v.category.trim(),
                payee: v.payee || undefined,
                receiptRef: v.receiptRef || undefined,
                note: v.note || undefined,
                clientRequestId: v.key,
              },
              {
                onSuccess: () => {
                  show("success", t("Paid out {currency}.", { currency: fmt.currency(voucherAmount) }));
                  setV({ amount: "", category: "", payee: "", receiptRef: "", note: "", key: newKey() });
                },
                onError: (err) => show("error", errMsg(err, t("Something went wrong"))),
              },
            );
          }}
        >
          <h3 className="text-sm font-medium text-foreground">{t("Pay out (voucher)")}</h3>
          <Input aria-label={t("Voucher amount")} inputMode="decimal" placeholder={t("Amount")} value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} />
          <Input aria-label={t("Voucher category")} placeholder={t("Category (Milk, Cleaning…)")} value={v.category} onChange={(e) => setV({ ...v, category: e.target.value })} />
          <Input aria-label={t("Paid to")} placeholder={t("Paid to")} value={v.payee} onChange={(e) => setV({ ...v, payee: e.target.value })} />
          <Input aria-label={t("Receipt number")} placeholder={t("Receipt no.")} value={v.receiptRef} onChange={(e) => setV({ ...v, receiptRef: e.target.value })} />
          <Button type="submit" disabled={voucher.isPending}>{t("Pay out")}</Button>
        </form>

        <form
          className="flex flex-col gap-2 rounded-xl bg-card p-4 ring-1 ring-foreground/10"
          onSubmit={(e) => {
            e.preventDefault();
            if (countedAmount === null || countedAmount < 0)
              return show("error", t("Enter the cash you counted"));
            count.mutate(
              { countedCash: countedAmount, note: c.note || undefined, clientRequestId: c.key },
              {
                onSuccess: () => {
                  show("success", diff === 0 ? t("The box matches the book.") : t("Recorded a difference of {currency}.", { currency: fmt.currency(diff ?? 0) }));
                  setC({ counted: "", note: "", key: newKey() });
                },
                onError: (err) => show("error", errMsg(err, t("Something went wrong"))),
              },
            );
          }}
        >
          <h3 className="text-sm font-medium text-foreground">{t("Count the box")}</h3>
          <Input aria-label={t("Counted cash")} inputMode="decimal" placeholder={t("Cash counted")} value={c.counted} onChange={(e) => setC({ ...c, counted: e.target.value })} />
          <Input aria-label={t("Count note")} placeholder={t("Note")} value={c.note} onChange={(e) => setC({ ...c, note: e.target.value })} />
          {diff !== null && (
            <p className={diff === 0 ? "text-xs text-muted-foreground" : "text-xs font-medium text-warning"} aria-live="polite">
              {diff === 0 ? t("Matches the book") : t("{value} by {formatCurrency}", { value: diff > 0 ? t("Over") : t("Short"), formatCurrency: fmt.currency(Math.abs(diff)) })}
            </p>
          )}
          <Button type="submit" variant="outline" disabled={count.isPending}>{t("Record count")}</Button>
        </form>
      </div>

      <Card className="flex flex-col divide-y divide-border p-2">
        {error ? (
          <p className="p-6 text-center text-sm text-destructive">{errMsg(error, t("Something went wrong"))}</p>
        ) : isLoading ? (
          <Skeleton className="m-4 h-12" />
        ) : data && data.entries.length > 0 ? (
          data.entries.map((e) => {
            const delta = Number(e.delta);
            return (
              <div key={e.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="font-medium text-foreground">
                    {e.kind === "TOPUP" ? t("Top-up") : e.kind === "VOUCHER" ? (e.category ?? t("Voucher")) : e.countedCash != null ? t("Count") : t("Adjustment")}
                  </span>
                  <span className="text-muted-foreground">
                    {" · "}
                    {new Date(e.createdAt).toLocaleString(fmt.localeTag)} · {e.createdBy.name}
                    {e.payee && ` · ${e.payee}`}
                    {e.receiptRef && t(" · receipt {receiptRef}", { receiptRef: e.receiptRef })}
                    {e.countedCash != null && t(" · counted {formatCurrency}, book {formatCurrency2}", { formatCurrency: fmt.currency(Number(e.countedCash)), formatCurrency2: fmt.currency(Number(e.bookBalance)) })}
                    {e.note && ` · ${e.note}`}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2 tabular-nums">
                  {e.expense?.status === "PENDING" && <Badge variant="outline" className="border-warning font-normal text-warning">{t("Awaiting approval")}</Badge>}
                  {e.expense?.status === "REJECTED" && <Badge variant="secondary" className="font-normal">{t("Rejected")}</Badge>}
                  <span className={delta < 0 ? "text-foreground" : "text-success"}>{delta > 0 ? "+" : ""}{fmt.currency(delta)}</span>
                </span>
              </div>
            );
          })
        ) : (
          <p className="p-6 text-center text-sm text-muted-foreground">{t("Nothing in the box yet. Add the opening float with a top-up.")}</p>
        )}
      </Card>
    </div>
  );
}
