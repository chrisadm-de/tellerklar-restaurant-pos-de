"use client";

import { combineAllergenSummaries, type AllergenSummary as AllergenInfo } from "@tellerklar-restaurant/types";
import { AllergenSummary } from "@/components/allergens/allergen-summary";
import { useStaffFormat } from "@/hooks/use-staff-format";
import { useI18n } from "@/lib/i18n/context";
import { useState } from "react";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { PauseBadge } from "@/components/menu/pause-badge";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { Portion, PortionKind } from "@/components/pos/cart-line";

// Structural subset of an item, so both the staff POS menu and the public
// QR menu can use this picker.
export interface PickerItem {
  allergenInformation?: AllergenInfo;
  id: string;
  name: string;
  // Items with a halfPrice get a Half / Full (/ Custom) section; price is the full portion.
  price?: string;
  halfPrice?: string | null;
  modifierGroups: {
    modifierGroup: {
      id: string;
      name: string;
      minSelect: number;
      maxSelect: number;
      isRequired?: boolean;
      modifiers: { allergenInformation?: AllergenInfo; id: string; name: string; priceAdjustment: string; isDefault: boolean }[];
    };
  }[];
}

function defaultSelection(item: PickerItem): Record<string, Set<string>> {
  const defaults: Record<string, Set<string>> = {};
  for (const { modifierGroup } of item.modifierGroups) {
    const defaultIds = modifierGroup.modifiers.filter((m) => m.isDefault).map((m) => m.id);
    if (defaultIds.length > 0) defaults[modifierGroup.id] = new Set(defaultIds);
  }
  return defaults;
}

// Keyed by item.id from the parent so switching items mounts a fresh
// instance — that lets `selected`'s initial state be derived straight from
// `item` via useState's lazy initializer (a pure, one-time computation from
// props) instead of a useEffect + setState, which React's compiler-era
// lint rules flag as an avoidable derived-state effect.
function ModifierPickerBody({
  item,
  pauseLabel,
  formatPrice,
  allowCustom,
  onConfirm,
}: {
  item: PickerItem;
  pauseLabel?: string;
  formatPrice: (amount: number | string) => string;
  allowCustom: boolean;
  onConfirm: (modifierIds: string[], modifierLabel: string, portion?: Portion) => void;
}) {
  const fmt = useStaffFormat();
  const { t } = useI18n();
  const hasPortions = item.halfPrice != null;
  const [portionKind, setPortionKind] = useState<PortionKind>("FULL");
  const [customLabel, setCustomLabel] = useState("");
  // Editable price per portion, pre-filled from the menu; staff can overwrite any of them.
  const [prices, setPrices] = useState<Record<PortionKind, string>>({
    HALF: item.halfPrice ?? "",
    FULL: item.price ?? "",
    CUSTOM: "",
  });
  const customPrice = prices[portionKind];
  const [selected, setSelected] = useState<Record<string, Set<string>>>(() => defaultSelection(item));

  const groups = item.modifierGroups.map((g) => g.modifierGroup);

  const toggle = (groupId: string, modifierId: string, maxSelect: number) => {
    setSelected((prev) => {
      const current = new Set(prev[groupId] ?? []);
      if (current.has(modifierId)) {
        current.delete(modifierId);
      } else {
        if (maxSelect === 1) current.clear();
        else if (current.size >= maxSelect) return prev;
        current.add(modifierId);
      }
      return { ...prev, [groupId]: current };
    });
  };

  const handleConfirm = () => {
    let portion: Portion | undefined;
    if (hasPortions) {
      const price = Number(customPrice);
      if (customPrice.trim() === "" || !Number.isFinite(price) || price < 0) {
        toast.error(t("Enter a price for the {value} portion", { value: fmt.code(portionKind) }));
        return;
      }
      portion =
        portionKind === "CUSTOM"
          ? { kind: "CUSTOM", customLabel: customLabel.trim() || undefined, customPrice: price }
          : { kind: portionKind, customPrice: price };
    }
    for (const group of groups) {
      const count = selected[group.id]?.size ?? 0;
      const min = Math.max(group.minSelect, group.isRequired ? 1 : 0);
      if (count < min) {
        toast.error(t("Choose at least {min} option(s) for {name}", { min, name: group.name }));
        return;
      }
    }
    const allSelected = groups.flatMap((g) => [...(selected[g.id] ?? [])]);
    const label = groups
      .flatMap((g) => [...(selected[g.id] ?? [])].map((id) => g.modifiers.find((m) => m.id === id)?.name))
      .filter(Boolean)
      .join(", ");
    onConfirm(allSelected, label, portion);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{item.name}</DialogTitle>
      </DialogHeader>

      <div className="flex flex-col gap-5 py-2">
        <AllergenSummary information={combineAllergenSummaries([item.allergenInformation, ...Object.values(selected).flatMap(ids => [...ids]).map(id => groups.flatMap(g => g.modifiers).find(m => m.id === id)?.allergenInformation)])} />
        {hasPortions && (
          <div className="flex flex-col gap-2">
            <h3 className="text-sm font-medium text-foreground">{t("Portion")}</h3>
            <div className={cn("grid gap-2", allowCustom ? "grid-cols-3" : "grid-cols-2")}>
              {(
                [
                  { kind: "HALF", label: t("Half"), price: item.halfPrice },
                  { kind: "FULL", label: t("Full"), price: item.price },
                  ...(allowCustom ? [{ kind: "CUSTOM", label: t("Custom"), price: null }] : []),
                ] as { kind: PortionKind; label: string; price?: string | null }[]
              ).map((opt) => (
                <button
                  key={opt.kind}
                  type="button"
                  aria-pressed={portionKind === opt.kind}
                  onClick={() => setPortionKind(opt.kind)}
                  className={cn(
                    "flex flex-col items-center gap-0.5 rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors",
                    portionKind === opt.kind
                      ? "border-primary bg-accent text-accent-foreground"
                      : "border-border hover:bg-secondary",
                  )}
                >
                  <span>{opt.label}</span>
                  {opt.kind !== "CUSTOM" && prices[opt.kind] !== "" && (
                    <span className="text-xs font-normal tabular-nums text-muted-foreground">
                      {formatPrice(prices[opt.kind])}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <div className={cn("grid gap-2", portionKind === "CUSTOM" ? "grid-cols-[1fr_7rem]" : "grid-cols-1")}>
              {portionKind === "CUSTOM" && (
                <Input
                  placeholder={t("Label, e.g. Quarter")}
                  maxLength={40}
                  value={customLabel}
                  onChange={(e) => setCustomLabel(e.target.value)}
                  aria-label={t("Custom portion label")}
                />
              )}
              <Input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                placeholder={t("Price")}
                value={customPrice}
                onChange={(e) => setPrices((p) => ({ ...p, [portionKind]: e.target.value }))}
                aria-label={t("{value} portion price", { value: fmt.code(portionKind) })}
              />
            </div>
          </div>
        )}
        {groups.map((group) => (
          <div
            key={group.id}
            role="group"
            aria-label={group.name}
            className="flex flex-col gap-2"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium text-foreground">{group.name}</h3>
              <span className="text-xs text-muted-foreground">
                {group.maxSelect === 1 ? t("Choose 1") : t("Choose up to {maxSelect}", { maxSelect: group.maxSelect })}
              </span>
            </div>
            <div className="flex flex-col gap-1.5">
              {group.modifiers.map((mod) => {
                const isSelected = selected[group.id]?.has(mod.id) ?? false;
                return (
                  <button
                    key={mod.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggle(group.id, mod.id, group.maxSelect)}
                    className={cn(
                      "flex items-center justify-between rounded-lg border px-3 py-2 text-sm transition-colors",
                      isSelected
                        ? "border-primary bg-accent text-accent-foreground"
                        : "border-border hover:bg-secondary",
                    )}
                  >
                    <span>{mod.name}</span>
                    {Number(mod.priceAdjustment) > 0 && (
                      <span className="text-xs text-muted-foreground">
                        +{formatPrice(mod.priceAdjustment)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <DialogFooter>
        <PauseBadge label={pauseLabel} />
        <Button disabled={!!pauseLabel} onClick={handleConfirm}>{t("Add to cart")}</Button>
      </DialogFooter>
    </>
  );
}

export function ModifierPickerDialog({
  item,
  pauseLabel,
  formatPrice,
  open,
  onOpenChange,
  onConfirm,
  allowCustom = false,
}: {
  item: PickerItem | null;
  pauseLabel?: string;
  formatPrice?: (amount: number | string) => string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (modifierIds: string[], modifierLabel: string, portion?: Portion) => void;
  allowCustom?: boolean;
}) {
  const fmt = useStaffFormat();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        {item && (
          <ModifierPickerBody
            key={item.id}
            item={item}
            pauseLabel={pauseLabel}
            formatPrice={formatPrice ?? fmt.currency}
            allowCustom={allowCustom}
            onConfirm={(modifierIds, label, portion) => {
              onConfirm(modifierIds, label, portion);
              onOpenChange(false);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
