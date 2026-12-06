"use client";

import { useCallback, useSyncExternalStore } from "react";
import { currentAllergenSummary } from "@tellerklar-restaurant/types";
import { AlertTriangle, FileText } from "lucide-react";
import type { AllergenSummary as Summary } from "@tellerklar-restaurant/types";
import { useI18n } from "@/lib/i18n/context";

export const ALLERGEN_STATE_LABELS = { PRESENT: "Contains", MAY_CONTAIN: "May contain", DECLARED_ABSENT: "Declared absent", UNKNOWN: "Unknown" } as const;

export function AllergenSummary({ information, compact = false }: { information?: Summary; compact?: boolean }) {
  const { t } = useI18n();
  const deadline = information ? Math.min(Date.parse(information.capturedAt) + 30_000, information.validUntil ? Date.parse(information.validUntil) : Infinity) : 0;
  const subscribe = useCallback((notify: () => void) => {
    const timer = setTimeout(notify, Math.min(2_147_483_647, Math.max(0, deadline - Date.now() + 1)));
    window.addEventListener("online", notify);
    window.addEventListener("offline", notify);
    return () => { clearTimeout(timer); window.removeEventListener("online", notify); window.removeEventListener("offline", notify); };
  }, [deadline]);
  const fresh = useSyncExternalStore(subscribe, () => navigator.onLine && Date.now() < deadline, () => false);
  information = currentAllergenSummary(information, 0, fresh);
  if (!information?.enabled) return null;
  const complete = information.complete && !information.offline;
  const Icon = complete ? FileText : AlertTriangle;
  const warnings = information.results.filter(r => r.state === "PRESENT" || r.state === "MAY_CONTAIN");
  const rows = compact ? warnings : information.results;
  return <div className={`rounded-xl border p-3 text-left text-xs ${complete ? "border-border bg-secondary/40" : "border-warning/40 bg-warning/10"}`}>
    <p className="flex items-start gap-2 font-medium"><Icon className="mt-0.5 h-4 w-4 shrink-0" />{t(complete ? "Allergen declarations reviewed" : "Allergen information incomplete — ask staff before ordering.")}</p>
    {!!rows.length && <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">{rows.map(r => <li key={r.code}><span className="font-medium">{r.name}</span>: {t(ALLERGEN_STATE_LABELS[r.state])}</li>)}</ul>}
    {!!information.legacyWarnings.length && <p className="mt-2">{t("Recorded warnings")}: {information.legacyWarnings.join(", ")}</p>}
    {information.includesAlternatives && <p className="mt-2 text-muted-foreground">{t("Includes possible suppliers or recipe alternatives.")}</p>}
    {information.offline && <p className="mt-2">{t("Saved information may be out of date. Confirm with staff.")}</p>}
    {!compact && <p className="mt-2 text-muted-foreground">{t("Declarations do not rule out cross-contact. Confirm your requirements with staff.")}</p>}
  </div>;
}
