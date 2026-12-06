import type { AllergenSummary } from '@tellerklar-restaurant/types';

type MenuShape = {
  id: string;
  modifierGroups: {
    modifierGroup: { id: string; modifiers: { id: string }[] };
  }[];
};
/** Add restricted summaries while preserving each caller's existing menu fields. */
export function projectMenuAllergens<T extends MenuShape>(
  items: T[],
  summaries: Record<string, AllergenSummary>,
): (T & { allergenInformation?: AllergenSummary })[] {
  return items.map((item) => ({
    ...item,
    allergenInformation: summaries[`menu:${item.id}`],
    modifierGroups: item.modifierGroups.map((link) => ({
      ...link,
      modifierGroup: {
        ...link.modifierGroup,
        modifiers: link.modifierGroup.modifiers.map((modifier) => ({
          ...modifier,
          allergenInformation: summaries[`modifier:${modifier.id}`],
        })),
      },
    })),
  }));
}
