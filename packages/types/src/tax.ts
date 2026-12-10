import { z } from "zod";
import { countryCodeSchema } from "./region";

// Multi-region tax support (2026-09-27). A branch picks a TaxRegime, which
// supplies sensible defaults for how the receipt labels tax and whether
// menu item prices already have tax baked in. See ARCHITECTURE.md and
// apps/backend/src/modules/orders/pricing.ts for the pricing-math side of
// this — this file is only the shared preset table + branch tax-settings
// DTO, used by both the API and the web app so the two never drift.

export const TAX_MODES = ["INCLUSIVE", "EXCLUSIVE"] as const;
export type TaxMode = (typeof TAX_MODES)[number];

export const TAX_REGIMES = [
  "INDIA_GST",
  "US_SALES_TAX",
  "EU_VAT",
  "ES_IVA",
  "CUSTOM",
] as const;
export type TaxRegime = (typeof TAX_REGIMES)[number];

export interface TaxRegimePreset {
  regime: TaxRegime;
  /** Shown in the Settings picker. */
  displayName: string;
  /** Default menu-item pricing mode for this regime. */
  defaultMode: TaxMode;
  /** What the receipt/POS calls the tax line, e.g. "GST", "VAT", "Sales Tax". */
  taxLabel: string;
  /** Label for the branch's tax registration number field. */
  taxIdLabel: string;
  /** India-only: split the tax line into CGST/SGST halves on receipts. */
  splitCgstSgst: boolean;
  /** A couple of illustrative example rates — NOT prescriptive or legal advice. */
  exampleRates: string;
  /** Sensible default tax rate (percent) for new menu items under this regime. */
  defaultRate: number;
  /** Suggested default country (ISO 3166-1 alpha-2) when this regime is picked. */
  defaultCountry: string;
}

export const TAX_REGIME_PRESETS: Record<TaxRegime, TaxRegimePreset> = {
  INDIA_GST: {
    regime: "INDIA_GST",
    displayName: "India — GST",
    defaultMode: "INCLUSIVE",
    taxLabel: "GST",
    taxIdLabel: "GSTIN",
    splitCgstSgst: true,
    exampleRates: "5% / 12% / 18% (typical restaurant slabs)",
    defaultRate: 5,
    defaultCountry: "IN",
  },
  US_SALES_TAX: {
    regime: "US_SALES_TAX",
    displayName: "United States — Sales Tax",
    defaultMode: "EXCLUSIVE",
    taxLabel: "Sales Tax",
    taxIdLabel: "Sales Tax / EIN",
    splitCgstSgst: false,
    exampleRates: "Varies by state/city — commonly 6–10%",
    defaultRate: 8,
    defaultCountry: "US",
  },
  EU_VAT: {
    regime: "EU_VAT",
    displayName: "European Union — VAT",
    defaultMode: "INCLUSIVE",
    taxLabel: "VAT",
    taxIdLabel: "VAT No.",
    splitCgstSgst: false,
    exampleRates: "Reduced rate often applies to dine-in food, e.g. 7% Germany (19% general rate) / 10% Italy",
    defaultRate: 7,
    defaultCountry: "DE",
  },
  ES_IVA: {
    regime: "ES_IVA",
    displayName: "Spain — IVA",
    defaultMode: "INCLUSIVE",
    taxLabel: "IVA",
    taxIdLabel: "NIF/CIF",
    splitCgstSgst: false,
    exampleRates: "10% (hospitality reduced rate) / 21% (general rate)",
    defaultRate: 10,
    defaultCountry: "ES",
  },
  CUSTOM: {
    regime: "CUSTOM",
    displayName: "Custom",
    defaultMode: "INCLUSIVE",
    taxLabel: "Tax",
    taxIdLabel: "Tax ID",
    splitCgstSgst: false,
    exampleRates: "Set per menu item",
    defaultRate: 0,
    defaultCountry: "IN",
  },
};

/** Effective receipt label for a branch: explicit taxLabel override wins, else the regime preset's. */
export function resolveTaxLabel(taxRegime: TaxRegime, taxLabel?: string | null): string {
  return taxLabel?.trim() || TAX_REGIME_PRESETS[taxRegime].taxLabel;
}

/** Effective tax-id field label for a branch. */
export function resolveTaxIdLabel(taxRegime: TaxRegime): string {
  return TAX_REGIME_PRESETS[taxRegime].taxIdLabel;
}

export const branchTaxSettingsSchema = z.object({
  country: countryCodeSchema.optional(),
  taxRegime: z.enum(TAX_REGIMES).optional(),
  taxMode: z.enum(TAX_MODES).optional(),
  taxLabel: z.string().max(30).optional().nullable(),
  taxId: z.string().max(50).optional().nullable(),
});
export type BranchTaxSettingsDto = z.infer<typeof branchTaxSettingsSchema>;

/**
 * VAT rates that exist in a given market and can be fiscalised.
 *
 * Mirrors GERMAN_VAT_RATES in apps/backend/src/modules/fiskaltrust-de/
 * fiskaltrust-de.constants.ts (0, 5.5, 7, 10.7, 19) so menu-item validation
 * and the fiskaltrust case-code table can never drift apart. Spain uses the
 * published IVA set; India/US stay free-form because their rates genuinely
 * vary per jurisdiction / product slab.
 */
export function allowedVatRates(taxRegime: TaxRegime, country?: string | null): number[] | null {
  if (taxRegime === "EU_VAT" && (country ?? "").toUpperCase() === "DE") {
    return [0, 5.5, 7, 10.7, 19];
  }
  if (taxRegime === "ES_IVA") {
    return [0, 4, 10, 21];
  }
  return null; // free-form: rates set per menu item
}

/** Whether a rate is fiscalisable for this branch. Null rates set = unvalidated. */
export function isValidVatRate(
  taxRegime: TaxRegime,
  country: string | null | undefined,
  taxRatePercent: number,
): boolean {
  const allowed = allowedVatRates(taxRegime, country);
  if (!allowed) return true;
  return allowed.includes(Number(taxRatePercent));
}
