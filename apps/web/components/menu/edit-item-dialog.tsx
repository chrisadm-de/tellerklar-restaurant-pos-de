"use client";

import { useI18n } from "@/lib/i18n/context";
import { ImagePlus, X } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  useStations,
  useUpdateMenuItem,
  useUploadItemImage,
  type MenuCategory,
  type MenuItem,
} from "@/hooks/use-menu";
import { hasPermission, useCurrentUser } from "@/hooks/use-auth";
import { StockTrackingSection, type StockTrackingHandle } from "@/components/menu/stock-tracking-section";
import { ItemOptionsEditor, draftsFromItem, problemWithDrafts, saveOptionDrafts, type GroupDraft } from "@/components/menu/item-options-editor";
import { useQueryClient } from "@tanstack/react-query";
import { useDisplaySettings } from "@/hooks/use-settings";
import { allowedVatRates, isValidVatRate } from "@tellerklar-restaurant/types";
import { ApiError } from "@/lib/api";

// Mounted only while a specific item is being edited (see MenuPage), keyed
// by item.id — same pattern as EditRoleDialog/EditCategoryDialog.
export function EditItemDialog({
  branchId,
  item,
  categories,
  onClose,
}: {
  branchId: string | null;
  item: MenuItem;
  categories: MenuCategory[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(item.name);
  const [categoryId, setCategoryId] = useState(item.categoryId);
  const [stationId, setStationId] = useState(item.stationId ?? "");
  const [price, setPrice] = useState(item.price);
  const [halfPrice, setHalfPrice] = useState(item.halfPrice ?? "");
  const [taxRatePercent, setTaxRatePercent] = useState(item.taxRatePercent);
  const [isVeg, setIsVeg] = useState(item.isVeg);
  const [optionDrafts, setOptionDrafts] = useState<GroupDraft[]>(() => draftsFromItem(item));
  const [savingOptions, setSavingOptions] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const stockTrackingHandleRef = useRef<StockTrackingHandle | null>(null);
  const queryClient = useQueryClient();
  const [imageUrl, setImageUrl] = useState<string | null | undefined>(item.imageUrl ?? undefined);
  const [imagePreview, setImagePreview] = useState<string | undefined>(item.imageUrl ?? undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { data: stations } = useStations(branchId);
  const { data: settings } = useDisplaySettings(branchId);
  // Inline guard mirroring the backend assertTaxRateValid (same shared helper).
  const taxRateInvalid =
    settings?.branch &&
    !isValidVatRate(settings.branch.taxRegime, settings.branch.country, Number(taxRatePercent));
  const validRatesLabel =
    settings?.branch
      ? allowedVatRates(settings.branch.taxRegime, settings.branch.country)?.join("%, ")
      : undefined;
  const { data: me, isLoading: meLoading } = useCurrentUser();
  const updateItem = useUpdateMenuItem(branchId);
  const uploadImage = useUploadItemImage();
  const priceLabel =
    settings?.branch.taxMode === "EXCLUSIVE" ? "Price (excl. tax)" : "Price (incl. tax)";

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImagePreview(URL.createObjectURL(file));
    uploadImage.mutate(file, {
      onSuccess: (res) => setImageUrl(res.url),
      onError: (err) => {
        toast.error(err instanceof ApiError ? err.message : t("Could not upload image"));
        setImagePreview(item.imageUrl ?? undefined);
      },
    });
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!categoryId) {
      toast.error(t("Choose a category"));
      return;
    }
    if (taxRateInvalid) {
      toast.error(
        t("Tax rate {rate}% is not valid for this branch. Valid rates: {rates}%.", {
          rate: taxRatePercent,
          rates: validRatesLabel ?? "—",
        }),
      );
      return;
    }
    const problem = problemWithDrafts(t, optionDrafts);
    if (problem) {
      toast.error(problem);
      return;
    }
    setIsSubmitting(true);

    // Option groups are saved first (new ones created, changed ones updated in place), then the item points at them.
    let modifierGroupIds: string[];
    setSavingOptions(true);
    try {
      modifierGroupIds = await saveOptionDrafts(branchId, optionDrafts);
      void queryClient.invalidateQueries({ queryKey: ["menu", "modifier-groups", branchId] });
    } catch (err) {
      setSavingOptions(false);
      setIsSubmitting(false);
      toast.error(err instanceof ApiError ? err.message : t("Could not save the options"));
      return;
    }
    setSavingOptions(false);

    // Never silently skip stock rules: if the user may manage inventory but
    // the rules are still loading (or failed), refuse the save with a message.
    if (hasPermission(me?.user, "inventory.manage") && !item.isCombo && !stockTrackingHandleRef.current) {
      // Combos deduct through their components and have no stock form, so there is nothing to wait for.
      toast.error(t("Stock rules have not loaded yet. Wait a moment and try again; if this keeps happening, close and reopen this dialog."));
      setIsSubmitting(false);
      return;
    }
    // Atomically save stock tracking / recipe rules
    if (stockTrackingHandleRef.current) {
      const stockSuccess = await stockTrackingHandleRef.current.save();
      if (!stockSuccess) {
        setIsSubmitting(false);
        return;
      }
    }

    updateItem.mutate(
      {
        id: item.id,
        dto: {
          modifierGroupIds,
          name,
          categoryId,
          stationId: stationId || undefined,
          price: Number(price),
          halfPrice: halfPrice.trim() === "" ? null : Number(halfPrice),
          taxRatePercent: Number(taxRatePercent),
          isVeg,
          imageUrl,
        },
      },
      {
        onSuccess: () => {
          setIsSubmitting(false);
          toast.success(t("\"{name}\" updated{value}", { name, value: stockTrackingHandleRef.current ? t(" and stock tracking saved") : "" }));
          onClose();
        },
        onError: (err) => {
          setIsSubmitting(false);
          toast.error(err instanceof ApiError ? err.message : t("Could not update item"));
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[92dvh] flex flex-col p-0 overflow-hidden sm:max-w-xl md:max-w-2xl rounded-2xl border-border/80 shadow-2xl">
        <form onSubmit={onSubmit} className="flex flex-col flex-1 min-h-0">
          <DialogHeader className="p-4 sm:p-5 pb-3 shrink-0 border-b border-border/50">
            <DialogTitle>{t("Edit menu item")}</DialogTitle>
          </DialogHeader>

          <div className="flex-1 overflow-y-auto p-4 sm:p-5 flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label>{t("Photo")}</Label>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={onFileChange}
              />
              {imagePreview ? (
                <div className="relative h-28 w-28 overflow-hidden rounded-xl border border-border">
                  {/* eslint-disable-next-line @next/next/no-img-element -- local blob/uploaded preview, not a Next-optimizable remote asset */}
                  <img src={imagePreview} alt="" className="h-full w-full object-cover" />
                  <button
                    type="button"
                    onClick={() => {
                      setImageUrl(null); // explicit null so the PATCH clears it
                      setImagePreview(undefined);
                      if (fileInputRef.current) fileInputRef.current.value = "";
                    }}
                    className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-background/80 backdrop-blur-xs text-foreground shadow-xs hover:bg-background"
                    aria-label={t("Remove photo")}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                  {uploadImage.isPending && (
                    <div className="absolute inset-0 flex items-center justify-center bg-background/60 text-xs">
                      {t("Uploading…")}
                    </div>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-24 w-24 flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-border/80 text-muted-foreground hover:border-primary/60 hover:text-primary hover:bg-primary/5 active:scale-95 transition-all"
                >
                  <ImagePlus className="h-5 w-5" />
                  <span className="text-xs font-medium">{t("Add photo")}</span>
                </button>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="item-edit-name">{t("Name")}</Label>
              <Input
                id="item-edit-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("e.g. Margherita Pizza")}
                required
                autoFocus
                className="rounded-xl"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label>{t("Category")}</Label>
              <Select value={categoryId} onValueChange={(v) => setCategoryId(v ?? "")}>
                <SelectTrigger className="rounded-xl">
                  <SelectValue placeholder={t("Select category")} />
                </SelectTrigger>
                <SelectContent>
                  {categories.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="edit-price">{t(priceLabel)}</Label>
                <Input
                  id="edit-price"
                  type="number"
                  min="0"
                  step="0.01"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  required
                  className="rounded-xl"
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="edit-tax">{t("Tax rate %")}</Label>
                <Input
                  id="edit-tax"
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  aria-invalid={taxRateInvalid || undefined}
                  value={taxRatePercent}
                  onChange={(e) => setTaxRatePercent(e.target.value)}
                  required
                  className="rounded-xl"
                />
                {taxRateInvalid ? (
                  <p className="text-xs text-destructive">
                    {t("Valid rates: {rates}%.", { rates: validRatesLabel ?? "—" })}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="edit-half">{t("Half portion price (optional)")}</Label>
              <Input
                id="edit-half"
                type="number"
                min="0"
                step="0.01"
                value={halfPrice}
                onChange={(e) => setHalfPrice(e.target.value)}
                placeholder={t("Leave empty if there is no half/full choice")}
                className="rounded-xl"
              />
              <p className="text-xs text-muted-foreground">
                {t("When set, the POS asks Half / Full / Custom. The price above is the Full portion.")}
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <Label>{t("Kitchen station")}</Label>
              <Select value={stationId} onValueChange={(v) => setStationId(v ?? "")}>
                <SelectTrigger className="rounded-xl">
                  <SelectValue placeholder={t("None")} />
                </SelectTrigger>
                <SelectContent>
                  {stations?.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-border/70 px-3.5 py-2.5">
              <Label htmlFor="edit-is-veg" className="cursor-pointer font-medium">
                {t("Vegetarian")}
              </Label>
              <Switch id="edit-is-veg" checked={isVeg} onCheckedChange={setIsVeg} />
            </div>

            {hasPermission(me?.user, "inventory.manage") && (
              <StockTrackingSection
                branchId={branchId}
                itemId={item.id}
                itemName={name}
                isCombo={item.isCombo}
                onHandleReady={(handle) => {
                  stockTrackingHandleRef.current = handle;
                }}
              />
            )}

            <ItemOptionsEditor branchId={branchId} drafts={optionDrafts} setDrafts={setOptionDrafts} />
          </div>

          <DialogFooter className="p-3 sm:p-4 bg-muted/40 border-t border-border/60 shrink-0 m-0 rounded-none sm:rounded-b-xl flex flex-row items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={isSubmitting}
              className="h-10 px-4 rounded-xl text-xs font-medium cursor-pointer"
            >
              {t("Cancel")}
            </Button>
            <Button
              type="submit"
              className="w-full sm:w-auto h-10 px-6 rounded-xl font-semibold active:scale-95 transition-transform shadow-xs cursor-pointer bg-primary text-primary-foreground hover:bg-primary/90"
              disabled={isSubmitting || updateItem.isPending || uploadImage.isPending || savingOptions || meLoading}
            >
              {isSubmitting || updateItem.isPending || savingOptions ? t("Saving…") : t("Save changes")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
