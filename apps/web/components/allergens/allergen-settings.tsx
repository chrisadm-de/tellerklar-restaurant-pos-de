"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { allergenSettingsSchema } from "@tellerklar-restaurant/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/lib/i18n/context";
import { allergenSettingsErrorKey } from "@/lib/allergen-settings-error";
import { useAllergenWrite, type AllergenSettings as Settings } from "@/hooks/use-allergens";

export function AllergenSettings({ branchId, settings }: { branchId: string; settings: Settings | null }) {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState(settings?.enabled ?? false);
  const [catalog, setCatalog] = useState(settings?.catalog ?? []);
  const [reference, setReference] = useState(settings?.reference ?? "");
  const [error, setError] = useState("");
  const save = useAllergenWrite(branchId);
  return <details open={!settings?.enabled} className="rounded-2xl border border-border bg-card p-5">
    <summary className="cursor-pointer font-medium">{t("Branch allergen list and settings")}</summary>
    <form noValidate className="mt-5 flex flex-col gap-4" onSubmit={async e => {
      e.preventDefault(); setError("");
      const parsed = allergenSettingsSchema.safeParse({ enabled, expectedVersion: settings?.version ?? null, catalog, reference });
      if (!parsed.success) { setError(allergenSettingsErrorKey(parsed.error.issues[0])); return; }
      try { await save.mutateAsync({ kind: "settings", data: parsed.data }); } catch (e) { setError(e instanceof Error ? e.message : "Could not save"); }
    }}>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />{t("Enable allergen declarations for this branch")}</label>
      <p className="max-w-3xl text-sm text-muted-foreground">{t("Choose the list with your food-safety professional. Country and language do not establish which allergens you must track.")}</p>
      {catalog.map((a, i) => <div className="flex items-end gap-2" key={i}>
        <label className="flex flex-1 flex-col gap-1 text-sm">{t("Allergen code")}<Input required value={a.code} placeholder="milk" onChange={e => setCatalog(catalog.map((row, j) => j === i ? { ...row, code: e.target.value } : row))} /></label>
        <label className="flex flex-[2] flex-col gap-1 text-sm">{t("Display name")}<Input required value={a.name} placeholder={t("Milk")} onChange={e => setCatalog(catalog.map((row, j) => j === i ? { ...row, name: e.target.value } : row))} /></label>
        <Button type="button" variant="ghost" aria-label={t("Remove allergen")} onClick={() => setCatalog(catalog.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></Button>
      </div>)}
      <Button type="button" variant="outline" className="self-start" onClick={() => setCatalog([...catalog, { code: "", name: "" }])}><Plus className="mr-2 h-4 w-4" />{t("Add allergen")}</Button>
      <label className="flex flex-col gap-1 text-sm">{t("List source or local requirements")}<Input value={reference} onChange={e => setReference(e.target.value)} /></label>
      <p className="text-xs text-muted-foreground">{t("Changing this list requires declarations to be reviewed again. Existing history is retained.")}</p>
      {error && <p role="alert" className="text-sm text-destructive">{t(error)}</p>}
      <Button type="submit" disabled={save.isPending} className="self-start">{t("Save settings")}</Button>
    </form>
  </details>;
}
