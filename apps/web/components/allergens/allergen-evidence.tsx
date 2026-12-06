"use client";

import { useState } from "react";
import { ExternalLink, Plus, Trash2 } from "lucide-react";
import { allergenRevisionSchema, type AllergenSourceDto } from "@tellerklar-restaurant/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/lib/i18n/context";
import { useStaffFormat } from "@/hooks/use-staff-format";
import { useDisplaySettings } from "@/hooks/use-settings";
import { useAllergenDetail, useAllergenWrite, type AllergenDetail } from "@/hooks/use-allergens";
import { ALLERGEN_STATE_LABELS, AllergenSummary } from "./allergen-summary";

type Catalog = { code: string; name: string }[];
type Supplier = { id: string; name: string };
const localInput = (value?: string | null) => {
  if (!value) return "";
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

export function AllergenEvidence({ branchId, subjectKey, catalog, suppliers, canManage, canReview, onSelect }: {
  branchId: string; subjectKey: string; catalog: Catalog; suppliers: Supplier[]; canManage: boolean; canReview: boolean; onSelect: (key: string) => void;
}) {
  const { t } = useI18n();
  const fmt = useStaffFormat();
  const { data: settings } = useDisplaySettings(branchId);
  const query = useAllergenDetail(branchId, subjectKey);
  const data = query.data;
  const timezone = settings?.restaurant.timezone ?? "UTC";
  const date = (value: string) => new Date(value).toLocaleString(fmt.localeTag, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
  if (query.isPending) return <p role="status">{t("Loading…")}</p>;
  if (query.isError || !data) return <p role="alert" className="text-destructive">{t("Could not load allergen information. Try again.")}</p>;
  return <section className="flex min-w-0 flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-6">
    <div><p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t("Evidence workspace")}</p><h2 className="mt-1 text-2xl font-semibold">{data.name}</h2></div>
    <AllergenSummary information={data.summary} />
    {!!data.reasons.length && <details open className="text-sm"><summary className="cursor-pointer font-medium">{t("Why information is incomplete")}</summary><ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">{data.reasons.map(reason => {
      const split = reason.lastIndexOf(": ");
      return <li key={reason}>{split < 0 ? t(reason) : <>{reason.slice(0, split)}: {t(reason.slice(split + 2))}</>}</li>;
    })}</ul></details>}
    {data.unknownProvenance && <p className="text-sm text-muted-foreground">{t("Stock provenance is incomplete. Review all possible sources; this does not identify the batch served.")}</p>}
    {!!data.dependencies.length && <div><h3 className="text-sm font-semibold">{t("Composition dependencies")}</h3><div className="mt-2 flex flex-wrap gap-2">{data.dependencies.map((d, i) => <Button key={`${d.key}-${i}`} variant="outline" size="sm" onClick={() => onSelect(d.key)}>{d.name}{Number(d.quantity) < 0 ? ` · ${t("Removal")}` : ""}<ExternalLink className="ml-2 h-3 w-3" /></Button>)}</div></div>}
    {canManage && <SourceEditor key={data.heads.join(",")} branchId={branchId} data={data} catalog={catalog} suppliers={suppliers} />}
    {canReview && data.heads.length === 1 && <ReviewForm key={`${data.fingerprint}:${data.reviewHeads.join()}`} branchId={branchId} data={data} />}
    <div className="border-t border-border pt-5"><h3 className="font-semibold">{t("Declaration and review history")}</h3><p className="mt-1 text-xs text-muted-foreground">{t("Saved dates use the restaurant time zone: {zone}", { zone: timezone })}</p>
      {!data.history.length && <p className="mt-3 text-sm text-muted-foreground">{t("No declarations recorded yet")}</p>}
      <div className="mt-3 space-y-3">{data.history.map((revision, index) => <details key={revision.id} open={index === 0} className="rounded-xl border border-border p-3"><summary className="cursor-pointer text-sm font-medium">{t("Revision {number}", { number: data.history.length - index })} · {date(revision.createdAt)} · {revision.createdByName}</summary>
        <p className="mt-3 text-sm">{revision.sourceScope}</p>
        <ul className="mt-3 space-y-3">{revision.sources.map((source, i) => <li key={i} className="rounded-lg bg-secondary/50 p-3 text-sm"><p className="font-medium">{source.reference}</p><p className="mt-1 text-xs text-muted-foreground">{t("Evidence date")}: {fmt.day(source.evidenceDate)} · {source.supplierId ? suppliers.find(s => s.id === source.supplierId)?.name ?? t("Retained supplier record") : t("Whole-product or internal source")}</p>{source.validUntil && <p className="mt-1 text-xs">{t("Source valid until")}: {date(source.validUntil)}</p>}<p className="mt-2 text-xs">{revision.catalog.map(a => `${a.name}: ${t(ALLERGEN_STATE_LABELS[source.results[a.code] ?? "UNKNOWN"])}`).join(" · ")}</p></li>)}</ul>
        {revision.reviews.map(review => <p key={review.id} className="mt-3 text-xs text-muted-foreground">{t("Reviewed by {name} on {date}", { name: review.reviewedByName, date: date(review.reviewedAt) })}<br />{review.nextReviewAt ? `${t("Next review")}: ${date(review.nextReviewAt)}` : t("No review deadline set")}</p>)}
      </details>)}</div>
    </div>
  </section>;
}

function SourceEditor({ branchId, data, catalog, suppliers }: { branchId: string; data: AllergenDetail; catalog: Catalog; suppliers: Supplier[] }) {
  const { t } = useI18n();
  const latest = data.history.find(r => data.heads.includes(r.id));
  const emptySource = (): AllergenSourceDto => ({ supplierId: null, reference: "", evidenceDate: new Date().toISOString().slice(0, 10), validUntil: null, results: Object.fromEntries(catalog.map(a => [a.code, "UNKNOWN" as const])) });
  const [sources, setSources] = useState<AllergenSourceDto[]>(latest?.sources.length ? latest.sources.map(source => ({ ...source, results: Object.fromEntries(catalog.map(a => [a.code, source.results[a.code] ?? "UNKNOWN"])) })) : [emptySource()]);
  const [scope, setScope] = useState(latest?.sourceScope ?? "");
  const [error, setError] = useState("");
  const save = useAllergenWrite(branchId);
  const change = (index: number, update: Partial<AllergenSourceDto>) => setSources(sources.map((s, i) => i === index ? { ...s, ...update } : s));
  return <details open={!data.history.length} className="border-t border-border pt-4"><summary className="cursor-pointer font-medium">{t(data.history.length ? "Record a new declaration revision" : "Record source declarations")}</summary>
    <form className="mt-4 space-y-4" onSubmit={async e => {
      e.preventDefault(); setError("");
      const parsed = allergenRevisionSchema.safeParse({ expectedHeads: data.heads, sourceScope: scope, sources });
      if (!parsed.success) { setError(t("Complete the source references, dates and coverage before saving.")); return; }
      try { await save.mutateAsync({ kind: "revisions", key: data.key, data: parsed.data }); } catch (e) { setError(e instanceof Error ? t(e.message) : t("Could not save")); }
    }}>
      {data.heads.length > 1 && <p className="rounded-lg bg-warning/10 p-3 text-sm">{t("There are conflicting revisions. Compare their sources below and record a reconciled declaration.")}</p>}
      <label className="flex flex-col gap-1 text-sm">{t("Whole-product and source coverage")}<textarea required rows={2} className="rounded-lg border border-border bg-background p-3" value={scope} onChange={e => setScope(e.target.value)} placeholder={t("Describe which product, recipe and possible sources this declaration covers.")} /></label>
      {sources.map((source, index) => <fieldset key={index} className="space-y-3 rounded-xl border border-border p-4"><legend className="px-2 text-sm font-medium">{t("Source {number}", { number: index + 1 })}</legend>
        <label className="flex flex-col gap-1 text-sm">{t("Supplier")}<select className="rounded-lg border border-border bg-background p-2" value={source.supplierId ?? ""} onChange={e => change(index, { supplierId: e.target.value || null })}><option value="">{t("Whole-product or internal source")}</option>{source.supplierId && !suppliers.some(s => s.id === source.supplierId) && <option value={source.supplierId}>{t("Retained supplier record")}</option>}{suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <label className="flex flex-col gap-1 text-sm">{t("Source reference")}<Input required value={source.reference} onChange={e => change(index, { reference: e.target.value })} placeholder={t("Document title, product specification or reference")} /></label>
        <div className="grid gap-3 sm:grid-cols-2"><label className="flex flex-col gap-1 text-sm">{t("Evidence date")}<Input required type="date" value={source.evidenceDate} onChange={e => change(index, { evidenceDate: e.target.value })} /></label><label className="flex flex-col gap-1 text-sm">{t("Source valid until (your local time)")}<Input type="datetime-local" value={localInput(source.validUntil)} onChange={e => change(index, { validUntil: e.target.value ? new Date(e.target.value).toISOString() : null })} /></label></div>
        <div className="grid gap-3 sm:grid-cols-2">{catalog.map(a => <label key={a.code} className="flex flex-col gap-1 text-sm">{a.name}<select className="rounded-lg border border-border bg-background p-2" value={source.results[a.code] ?? "UNKNOWN"} onChange={e => change(index, { results: { ...source.results, [a.code]: e.target.value as AllergenSourceDto["results"][string] } })}>{Object.entries(ALLERGEN_STATE_LABELS).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select></label>)}</div>
        {sources.length > 1 && <Button type="button" size="sm" variant="ghost" onClick={() => setSources(sources.filter((_, i) => i !== index))}><Trash2 className="mr-2 h-4 w-4" />{t("Remove source from this revision")}</Button>}
      </fieldset>)}
      <Button type="button" variant="outline" onClick={() => setSources([...sources, emptySource()])}><Plus className="mr-2 h-4 w-4" />{t("Add another source")}</Button>
      <p className="text-xs text-muted-foreground">{t("Saving creates a new revision. It does not approve the declaration or remove earlier history.")}</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button className="block" disabled={save.isPending}>{t("Save declaration revision")}</Button>
    </form>
  </details>;
}

function ReviewForm({ branchId, data }: { branchId: string; data: AllergenDetail }) {
  const { t } = useI18n();
  const [confirmed, setConfirmed] = useState(false);
  const [deadline, setDeadline] = useState(localInput(data.review?.nextReviewAt));
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const save = useAllergenWrite(branchId);
  return <form className="space-y-3 border-t border-border pt-4" onSubmit={async e => {
    e.preventDefault(); setError(""); setSaved(false);
    try { await save.mutateAsync({ kind: "reviews", key: data.key, data: { revisionId: data.heads[0], expectedReviewHeads: data.reviewHeads, fingerprint: data.fingerprint, coverageConfirmed: true, nextReviewAt: deadline ? new Date(deadline).toISOString() : null } }); setSaved(true); setConfirmed(false); }
    catch (e) { setError(e instanceof Error ? t(e.message) : t("Could not save")); }
  }}>
    <h3 className="font-medium">{t("Record a review")}</h3>
    <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" required checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /><span>{t("I inspected the listed sources and composition and confirm that this declaration covers the whole product and all applicable sources.")}</span></label>
    <p className="text-xs text-muted-foreground">{t("This confirmation cannot override unknown ingredients or positive declarations. It is not a safety certification.")}</p>
    <label className="flex max-w-sm flex-col gap-1 text-sm">{t("Next review (your local time)")}<Input type="datetime-local" value={deadline} onChange={e => setDeadline(e.target.value)} /></label>
    {!deadline && <p className="text-xs text-muted-foreground">{t("No review deadline set")}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {saved && <p role="status" className="text-sm">{t("Review recorded. Check the current summary for unresolved information.")}</p>}
    <Button disabled={!confirmed || save.isPending}>{t("Record review of this version")}</Button>
  </form>;
}
