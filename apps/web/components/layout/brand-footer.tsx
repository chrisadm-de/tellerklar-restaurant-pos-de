"use client";

import { useI18n } from "@/lib/i18n/context";
import { LifeBuoy } from "lucide-react";
import { FORK } from "@/lib/fork";

export function BrandFooter({ collapsed = false }: { collapsed?: boolean }) {
  const { t } = useI18n();
  if (collapsed) {
    return (
      <div className="border-t border-sidebar-border px-1 py-3 text-center">
        <a href={FORK.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-[10px] font-medium leading-tight text-sidebar-foreground/70 hover:underline">{FORK.name}</a>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2 border-t border-sidebar-border px-4 py-3">
      <a
        href={FORK.issuesUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center justify-center gap-1.5 rounded-lg border border-sidebar-border px-3 py-1.5 text-xs font-medium text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
      >
        <LifeBuoy className="h-3.5 w-3.5" />
        {t("Contact support")}
      </a>
      <a
        href={FORK.sourceUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="text-left text-xs font-medium leading-tight text-sidebar-foreground/70 hover:text-sidebar-foreground hover:underline"
      >
        {FORK.name}
      </a>
    </div>
  );
}
