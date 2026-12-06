# Allergy and food-safety information: what TellerKlar does today

Updated 2026-12-01 with the optional allergen declaration workflow. This page says what exists, what was fixed, and what is **not** built. It is not legal or
food-safety advice. TellerKlar does not make a restaurant HACCP-certified, allergen-safe or legally compliant, and
nothing in it should be presented to guests as a guarantee. Requirements differ by country, region and business
type; check them with your local food-safety authority.

## What exists

| Information | Where it is entered | Where it reaches the kitchen |
|---|---|---|
| Order note (e.g. "ALLERGY: nuts") | POS / order entry, Integration API | KDS ticket (highlighted), ESC/POS kitchen ticket ("ORDER NOTE", bold), browser-print kitchen ticket (**fixed**, see below) |
| Item note (`kitchenNote`) | POS / order entry, guest QR ordering, website orders | KDS ticket and incoming-order card (highlighted), both kitchen tickets |
| Customer profile "allergies" (free text) | Customer edit dialog | **Staff-only on the customer page.** Not copied onto orders, tickets or the KDS. |
| Menu item `allergens` (list) | CSV import and the API only. The "add item" form always sends an empty list. | Not shown on the KDS or tickets. |
| Versioned ingredient, menu-item and modifier declarations | **Allergen information** workspace (off by default, separate view/edit/review permissions) | Staff evidence/history plus restricted QR, kiosk, Integration API and mobile summaries; no automatic change to tickets or KDS |
| `isGlutenFree`, `isHalal`, `isVegetarian`, `isVegan` flags | Menu item form | Guest menu badges only |

## Previously fixed order-note handoff problems

1. **Merging two orders deleted the source order's note.** The source's items and tickets move to the target, but its
   note was overwritten with "Merged into order N" and never copied. The kitchen reads the target's note, so an
   allergy warning written on the source vanished. Now the target gets `<source order>: <note>` appended and the
   cancelled source keeps its own note.
2. **Splitting a bill replaced the parent's note** with "Split from N", so later tickets on the new bill carried no
   warning. The parent's note is now kept, followed by the marker.
3. **The browser-print kitchen ticket (`GET /orders/:id/kot`) printed item notes only.** The order note, and the guest
   name for guest-only orders, were left out although the ESC/POS ticket and KDS show them.

Tests: `test/order-notes-handoff.e2e-spec.ts` (merge, split, browser ticket, and a full order-entry to KDS-data to
printed-ticket check) and unit specs for `order-notes.ts` and `kot.html.ts`. The first three fail on the old code.

## Confirmed gaps that are not fixed here (separate work)

- **Professional/local validation of the allergen workflow remains pending (#209).** The optional module now
  distinguishes present, possible presence, declared absence and unknown; evaluates nested recipes/modifiers;
  records supplier sources and immutable reviews; and invalidates current status after relevant changes or expiry.
  Empty legacy arrays remain unknown. This implements the technical information workflow, not the professional
  acceptance item. See [Allergen declarations and review history](ALLERGENS.md) for source/provenance limitations.
- **Kiosk guests have no way to state an allergy.** The kiosk deliberately accepts no free text (unauthenticated
  surface). Guest QR ordering has an item note but no order-level one. A structured, length-limited allergy
  choice on those surfaces is a design decision for its own PR.
- **Per-diner allergy instructions** (#203): one note per order cannot say which guest at a shared table has which
  allergy. Items can be annotated individually, but there is no diner concept.
- **Customer profile allergies are not shown at order entry or in the kitchen.** Showing them is a privacy decision
  (who may see health-related data) and should be an opt-in setting, so it belongs in its own PR.
- **No station-level cross-contact handoff, cleaning schedules, temperature logs, batch labels, corrective actions or
  incident records** (#205 to #210). None of these exist, so none are claimed.

## Remaining optional modules

Beyond the allergen declaration module described above, the brief asks for optional, plain-language modules that can be switched on in Settings (fridge temperatures, cleaning
checklists, labels, corrective actions). Each needs new tables, a Settings toggle, role permissions, audit entries,
screens at phone and desktop sizes, and a verified path for turning it off again without losing records. That cannot be
verified honestly in this change without risking the normal ordering and billing screens. Recommended order for
separate pull requests, each behind an off-by-default setting that adds nothing to POS or KDS when off:

1. Validate the delivered allergen declaration workflow and local requirements with professionals (#209); keep
   unknown/expired information explicit and never infer safety from missing data.
2. Optional diner-level allergy flag on order entry that prints a prominent line on every ticket (#203).
3. Record fridge/freezer temperature, with a "what did you do about it" note (own permission, append-only history).
4. Cleaning checklists and sign-off (#207).
5. Batch labels, storage and use-by dates (#208), then incident and corrective-action records (#205, #206, #210).

Design rules for these modules: off by default; no field or warning added to the standard POS and KDS screens when
disabled; plain labels ("Record fridge temperature", not control-point terminology); records are append-only with the
person and time; health-related guest data limited to roles that need it.

## Reference material to consult

Check the current edition and your jurisdiction before relying on any of these:

- Codex Alimentarius, *General Principles of Food Hygiene* (CXC 1-1969) including its HACCP annex.
- US FDA *Food Code* and FDA guidance on the major food allergens.
- UK Food Standards Agency guidance on allergen information for businesses; the EU rules on the 14 listed allergens
  (Regulation (EU) No 1169/2011).
- India: FSSAI hygiene and labelling regulations.

These were named from knowledge, not re-fetched during this audit, so confirm current requirements yourself.
