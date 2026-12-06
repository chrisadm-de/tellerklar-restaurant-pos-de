# Performance profile: sync batch import & CSV import (30 Nov 2026)

Scope: maintainer review remaining-work item #2 — "Profile sync batch import and CSV import with a representative 50k-row file." All timings measured on this machine (12 cores, Node 24.x) with `node apps/backend/scripts/profile-import.mjs`. No production data or provider sandbox was used.

## Headline: a 50k-row CSV never reaches the importer

Two hard caps stop it before any DB work:

| Gate | Value | File |
|---|---|---|
| Upload body | 2 MiB (`memoryStorage`) | `apps/backend/src/modules/imports/imports.controller.ts:25,34-36` |
| Rows per file | 2,000 | `apps/backend/src/modules/imports/menu-import.ts:104`, `ingredient-import.ts:119` |

`profile-import.mjs` times only the synchronous `parseCsv` algorithm (verbatim from `imports/csv.ts`):

| Rows × cols | Bytes | parse | heap Δ | outcome |
|---|---|---|---|---|
| 2,000 × 14 | 0.09 MB | 12.5 ms | +1 MB | accepted |
| 5,000 × 14 | 0.22 MB | 19.8 ms | +2 MB | 400 row cap |
| 20,000 × 14 | 0.88 MB | 60.2 ms | +8 MB | 400 row cap |
| 50,000 × 14 | 2.19 MB | 63.3 ms | +20 MB | 413 byte cap |
| 50,000 × 3 | 0.43 MB | 30.1 ms | +5 MB | 400 row cap |

A compact 50k-row file passes the byte gate, is fully parsed (blocking the event loop ~30 ms), and is then rejected by the row cap. Raising the caps to actually import 50k rows is a **product decision**, not a profiling task, and would require changing `MAX_BYTES`, `MAX_IMPORT_ROWS`, the docs, and likely moving parse off the request thread.

## Where the real time goes (within the supported ≤2,000 rows)

The parsing (~12 ms for 2,000 rows) is not the bottleneck. Two N+1 patterns are:

1. **CSV apply phase** — `apps/backend/src/modules/imports/imports.service.ts`
   - `menuItem.update` per changed row: lines 439-443
   - `ingredient.update` + optional `stockMovement.create` per changed row: 606-626
   - new category/station creates one-by-one: 397-406
   - Creates are already batched correctly (`createMany` at 415, `createManyAndReturn` at 578); the updates are not. At 2,000 changed rows this is thousands of serialized round-trips inside one 120 s transaction.

2. **Sync batch apply** — `apps/backend/src/sync/sync.service.ts`
   - `applyChanges()` (246-307): per change, sequentially awaited SAVEPOINT → freshness `SELECT` → `set_config` → INSERT/DELETE → RELEASE, i.e. ~5 SQL round-trips. With 2,000 changes/page and up to 6 FK retry passes, ~8k-10k round-trips per push.
   - `clampSkewed()` (314-333): one `SELECT` per clock-ahead change.
   - `flagExcessRefunds()` (561-584): the uncorrelated subqueries aggregated the **entire** `refunds` and `payments` tables on every money-touching sync cycle. **Fixed in this branch** by pushing `orderId = ANY($1)` into both subqueries; both tables already have `@@index([orderId])` so the filtered aggregates use indexes.

## Test coverage gap

No test in the repo uses more than 700 rows (`sync-offline.e2e-spec.ts`) / 2,001 synthetic objects for the cap assertion (`sync.service.spec.ts`, `imports.spec.ts`), and no timing assertion exists. A deliberately broken `FOR UPDATE` in `stock.service.ts` or full-table aggregate in `flagExcessRefunds` would not be caught by any existing test. (That stock gap is closed by the two-orders-parallel case added in PR #190's `inventory-stock.e2e-spec.ts`.)

## Reproduce

```
node apps/backend/scripts/profile-import.mjs
```

The script is a measurement helper, not a passing/failing benchmark. It writes nothing and needs no database.

## Greek myDATA / fiskaltrust fork evaluation (remaining-work item #3)

Fork: `chrisadm-code/tellerklar-restaurant-pos-grc-compatible` — 33 commits ahead, 160 behind upstream.

Contents (from the compare API + tree):
- New self-contained module `apps/backend/src/modules/mydata/` (controller, service, module, spec, README, prisma fragment, 2 migrations) implementing myDATA / fiskaltrust-portal fiscalisation for Greek VAT, including refund fiscalisation (`IsReturn`/`IsRefund`) and signature handling.
- Full Greek (`el`) UI dictionary (`apps/web/lib/i18n/dictionaries/el.json`) plus `locales.ts` registration.
- Fixes to wire fiscalisation into checkout/receipts, cuid2 order IDs, v2 field names/validation, and to guard non-Greek VAT rates.

Assessment:
- It is a real regional feature, not branding or hosting config. The module is isolated and unit-tested within the fork.
- The maintainer review's condition stands: integration needs a provider sandbox (myDATA / fiskaltrust credentials) to verify live signing and MARK state. None is available here, and no code from the fork has been copied or run in this evaluation.
- Being 160 commits behind master means a straight merge is not viable; the realistic path is a fresh, scoped `feat/mydata` PR that ports the module onto current master with tests, gated behind a branch-level setting and off by default, plus the `el` locale as a separate PR.
- Recommendation: keep the design decision open until a provider sandbox is available; do not merge fork code unverified.

No fork code was imported, executed, or modified as part of this work.
