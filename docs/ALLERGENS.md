# Allergen declarations and review history

TellerKlar can record ingredient, menu-item and modifier declarations and show their combined information. This is an optional, branch-scoped information workflow. It does not certify a dish, prevent cross-contact, identify every batch served or replace trained staff.

**Professional/local validation is still pending for issue #209.** The implemented workflow, wording, source coverage and local requirements need review with qualified food-safety professionals before operational reliance. No jurisdiction's allergen list is selected automatically.

## Enable and assign access

Open **Kitchen & menu → Allergen information**, or the link from Menu/Inventory. The feature starts disabled. Under **Branch allergen list and settings**, add stable codes and display names, record the list's source/local requirements and enable the feature. At least one allergen is required. Custom allergens are supported.

Permissions are separate:

| Permission | Allows |
|---|---|
| `allergens.view` | Read the branch workspace, supplier evidence and history |
| `allergens.manage` | Configure the branch list and record declaration revisions; includes view |
| `allergens.review` | Confirm a review of an inspected version; includes view |

Owners and administrators receive these permissions through the existing permission provisioning. Other roles need explicit grants. Every endpoint verifies restaurant ownership of the requested branch and validates subject/supplier references within that branch. This follows the existing `BranchAccessService`; it does not introduce assigned-branch staff restrictions that the rest of the application does not enforce yet.

## Record sources and review

1. Select an ingredient, dish or modifier. Use the active/retired/all filter to inspect retained records. Inspect its current summary and composition dependencies.
2. Record a declaration revision. Describe which whole product, recipe and possible sources it covers. Add source references, evidence dates and optional validity deadlines. References are plain text; the server does not fetch URLs or parse uploaded documents.
3. Link supplier evidence to an active supplier in this branch when applicable. For every tracked allergen, choose **Contains**, **May contain**, **Declared absent** or **Unknown**. Missing results remain unknown.
4. Follow dependency links to inspect nested ingredients and recipes. Review these before reviewing the assembled dish. An empty recipe is not proof of a complete composition: the operator must explicitly confirm coverage of the whole product and all applicable sources.
5. Record a review after inspecting the displayed sources and composition. Confirmation starts unchecked. An optional next-review deadline can be set. Deadline inputs use the device's local time; saved dates are displayed in the restaurant's time zone.

Saving a declaration creates a new immutable revision. Recording a review is a separate action and permission. A review records the reviewer, timestamp and exact composition/evidence fingerprint. If the inspected version has changed, saving fails with HTTP 409 and requires a refresh. A review can acknowledge incomplete information; it cannot override a missing component, unknown source or positive warning to produce an absent result.

Items without inventory recipes can use a whole-product declaration with explicit coverage. Existing recipe, direct-stock or combo links are still evaluated and cannot be bypassed by that declaration.

## What the summary means

| Result | Meaning |
|---|---|
| `PRESENT` | A recorded source, component or legacy warning declares presence |
| `MAY_CONTAIN` | At least one applicable source/component declares possible presence, with no definite-presence result taking precedence |
| `DECLARED_ABSENT` | Current reviewed declarations throughout the relevant composition state absence for this allergen |
| `UNKNOWN` | Information cannot currently establish a reviewed absence or a positive declaration for this allergen |

`complete` is independent of positive warnings. A reviewed dish can contain milk. An incomplete dish can also contain milk; uncertainty never hides that warning. The application does not calculate “safe” or “allergen-free”. Existing dietary flags are not evidence for this review workflow.

Examples using synthetic declarations:

- Reviewed pasta and sauce both declare milk absent. A current whole-dish review can show **Milk: Declared absent**.
- Selecting **Add cream** adds its **Milk: Contains** warning. Unselected options are not treated as ingredients of the selected dish.
- A **No cheese** modifier never subtracts the dish's milk warning. Negative ingredient quantities require staff verification.
- Replacing an ingredient specification makes the ingredient and dependent dish need review. Known positive warnings remain visible. An acknowledgement of an incomplete replacement does not erase historical positive evidence; a complete reviewed replacement is required to resolve it.
- A whole-product absence that contradicts a component warning is incomplete; the positive warning remains visible.

## Changes, alternatives and expiry

The resolver evaluates current data on reads, including writes made through existing APIs/imports and synchronized changes. Relevant food identity, composition, recipe versions/quantities, supplier identity, declaration revisions, catalog version and dependent reviews participate in its fingerprint. Ordinary selling-price and stock-cost changes do not establish or revoke food declarations.

Preparations, active production recipes, direct stock items and combo components are traversed in batches with cycle/depth protection. Multiple active recipes are treated as possible alternatives, not as proof of the exact recipe served. Positive or possible presence from any applicable alternative remains visible; unknown alternatives prevent reviewed absence.

Positive-quantity, goods-receipt-backed batches identify suppliers that need matching declarations. A new undeclared supplier makes the summary incomplete. Untracked/manual stock and items with no supplier-backed batch require explicit source coverage and remain identified as having incomplete provenance. New untracked batch identities invalidate the inspected composition. This is not batch certification or a reconstruction of which batch a guest received.

Any expired source-validity or next-review deadline makes the summary incomplete without requiring a database edit. There is no invented universal review interval. **No review deadline set** means no deadline was supplied, not that the evidence remains adequate indefinitely.

Changing the tracked list requires a new declaration revision and review. Each revision retains the catalog version and names it used. Unmapped positive warnings remain visible until the information is explicitly reconciled. Deactivating a referenced supplier also makes its current evidence incomplete.

## Imports, synchronization and retained history

The existing menu CSV `allergens` column remains a legacy warning list. Blank cells retain their existing import semantics; they do not approve absence, impersonate a reviewer or clear review requirements. Empty legacy arrays are unknown. Distinct CSV rows retain their distinct values. Legacy writes change the dependent fingerprint rather than modifying historical reviews.

Evidence subjects, revisions, source rows and reviews are append-only at the database boundary. A revision records its allowed source IDs, so more sources cannot be appended after review. Identical synchronization replays are allowed; updates/deletions that alter evidence are rejected. Source rows must belong to the declared branch and revision. Referenced products and suppliers cannot be physically deleted while evidence refers to them. Removing an evidence-backed menu item or option archives it; supplier/ingredient deletion and option-group deletion return an actionable message to deactivate or unlink instead. The workspace can include retired products so their history remains readable.

Revision parent IDs preserve competing edits from disconnected installations. Declaration revisions and reviews both carry causal parent IDs. Multiple unresolved heads remain incomplete until an authorized user explicitly reconciles the current heads. Review requests include the inspected `expectedReviewHeads`, so stale tabs cannot silently remove a deadline set by another reviewer. Incomplete source transfer also remains incomplete. Configuration conflicts are retained in the existing synchronization conflict journal and must be resolved there; timestamps do not silently approve an allergen review.

## Guest menus, integrations and mobile

QR and kiosk menus show a restricted `allergenInformation` summary for dishes and options. Selected options are combined with the base item in the picker/basket. Supplier references, documents, staff identities, fingerprints and review history are not sent to guest menus or the Integration API.

The summary includes `capturedAt` and `validUntil` (the earliest applicable source/review deadline, or null). It describes the information when requested. Built-in web views refresh every 15 seconds and stop presenting an absence assurance at a deadline, offline, or after 30 seconds without fresh evidence. Kiosk basket/picker evidence follows the current menu without changing basket prices or checkout retry data. External clients must refresh and honor expiry rather than treat a cached response as a live guarantee. Staff verification and cross-contact wording remain necessary even when declarations are complete.

Standalone mobile snapshots carry the same restricted information. Offline display keeps positive warnings and explicitly treats absence as unknown/potentially stale. Evidence editing and review require a reachable server. A phone-only menu without this information gets no invented assurance.

The dashboard runs in browsers and embedded desktop deployments. Staff and guest messages are translated in English, Spanish, French, Portuguese and Italian; operator-entered product names, allergen names and source text remain as entered.

Disabling the feature removes computed guest projections and the active review workspace without deleting evidence. The management entry remains available to authorized staff for configuration. Re-enabling recomputes freshness. Ordering, prices, stock deductions, payment acceptance, KDS notes and tickets retain their existing behavior.

## Staff API

All routes use the authenticated staff session and require `?branchId=...`:

| Method/path under `/api/v1/allergens` | Permission | Purpose |
|---|---|---|
| `GET /` | view | Configuration, subject summaries and available suppliers |
| `PUT /settings` | manage | Save enabled state/catalog/reference with `expectedVersion` |
| `GET /:kind/:id` | view | Composition, fingerprint, heads and immutable history |
| `POST /:kind/:id/revisions` | manage | Record source coverage and declarations with `expectedHeads` |
| `POST /:kind/:id/reviews` | review | Confirm `revisionId`, `fingerprint`, `expectedReviewHeads`, `coverageConfirmed: true` and optional `nextReviewAt` |

`kind` is `ingredient`, `menu` or `modifier`. Shared Zod schemas are in `packages/types/src/allergens.ts`. Concurrent/stale writes return 409 rather than silently replacing the inspected data. Required audit writes share the transaction, so an audit failure rolls back the new evidence/review.

## Verification and remaining acceptance

Focused tests cover conservative aggregation, nested dependencies, substitutions, cycles, removals, deadline expiry, concurrent heads, legacy values, public-field isolation, row-specific imports, branch restrictions, audit rollback, database immutability and offline display. PostgreSQL integration checks are enabled with `ALLERGENS_E2E=1`; the existing CI discovers this flag automatically. Browser evidence uses synthetic product/supplier declarations.

Professional agreement on workflow and local requirements remains open. Per-diner instructions (#203), customer medical-profile propagation, cross-contact control, batch certification and HACCP plans (#210) remain separate work.
