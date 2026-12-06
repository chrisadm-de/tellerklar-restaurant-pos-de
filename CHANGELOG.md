# Changelog

## Fork changes

This repository is a modified fork of
[Nodedr OrderRestro](https://github.com/Raktim94/nodedr-restaurant-pos).
AGPL-3.0 §5(a) requires a modified version to carry prominent notices that
files were changed, with the date of each change. That is what this file is.

Upstream history is preserved unchanged in `git log`; the entries below are
the fork's own commits. Upstream itself keeps no changelog, so the fork's
record starts here.

### 2026-11-27

**Tax: German VAT end-to-end**

- `packages/types/src/tax.ts` — `EU_VAT` example rates corrected to the German
  reality (7 % reduced / 19 % standard, previously "10 % Germany"), and a
  `defaultRate` field added per regime so new menu items no longer default to
  the Indian 5 % GST rate.
- `apps/web/components/menu/add-item-dialog.tsx`,
  `apps/web/components/inventory/voucher-add-item-dialog.tsx` — the tax-rate
  default and placeholder follow the branch's tax regime.
- `apps/backend/src/modules/inventory/invoice-text.ts` — the supplier-invoice
  parser now recognises EU VAT IDs (German USt-IdNr. with check-digit
  validation), euro amounts in `1.234,56` format, and the `USt.` / `MwSt.` /
  `VAT` / `IVA` tax labels. Previously GSTIN / INR / CGST-SGST only.
- `apps/web/components/inventory/create-invoice-dialog.tsx`,
  `apps/web/hooks/use-inventory.ts` — the parsed invoice carries `vatId`,
  `vatIdValid` and a currency of `INR` or `EUR`.
- `apps/backend/src/ai/prompts/system-guide.prompt.ts`,
  `apps/web/components/marketing/features.tsx` — documentation wording covers
  VAT alongside GST.

**Fiscalisation: KassenSichV (Germany)**

- `apps/backend/src/modules/fiskaltrust-de/` — new module (service, controller,
  module, constants, 14 specs). Signs receipts through fiskaltrust.Middleware,
  either BYODC (`POST /json/v1/sign` on the LAN) or fiskaltrust Cloud
  (`POST /v2/sign`). German case values are taken from the published tables
  (v=0, `0x4445_…`), not copied from the Greek module (v=2, `0x4752_…`).
- `apps/backend/prisma/schema.prisma` — `FtReceipt` model plus
  `FtReceiptStatus` and `FtReceiptDocumentType` enums.
- `apps/backend/src/modules/orders/orders.service.ts` — the fiscal row is
  written inside the checkout transaction (sale) and inside the refund
  transaction (correction), so neither can commit without it.
- Gated on `country === 'DE'`, not on the environment flag alone: the existing
  Greek module fiscalises every branch once enabled, which would sign a German
  branch with Greek rules.

### 2026-11-28

**Missed database migration for `MyDataReceipt` (CI fix)**

- `apps/backend/prisma/migrations/20261126170000_mydata_receipt_base_table/` —
  the `MyDataReceipt` table was defined in `schema.prisma` but no migration
  ever created it. The later migration `20261126180000` ALTERs that table, so a
  database built from the migrations alone failed with
  `ERROR: relation "MyDataReceipt" does not exist` (SQLSTATE 42P01). This broke
  the CI job at the "Prisma client + migrations + seed" step. The missing base
  migration was reconstructed from the model as it stood before the ALTER and
  is written idempotently (`IF NOT EXISTS`), so a database previously built with
  `prisma db push` is unaffected.
  Verified: all 80 migrations replay cleanly against an empty Postgres 16, and
  all 128 schema models now have a table.

**Fork identity (AGPL-3.0 §13 and upstream trademark policy)**

- `apps/web/lib/fork.ts` — new central constant holding the fork's name, its
  source URL and its issue tracker.
- `apps/web/app/(dashboard)/settings/page.tsx` — the §13 source offer now
  points at this fork's repository. It previously pointed at upstream, which
  does not contain the modifications this build ships, so the offer was wrong.
- `apps/web/app/docs/api/page.tsx`, `apps/web/app/docs/compliance-india/page.tsx`,
  `apps/web/app/docs/accessibility/page.tsx` — repository links follow the fork.
- `apps/web/components/layout/logo.tsx`, `brand-footer.tsx`,
  `apps/web/components/layout/app-shell.tsx` — the fallback product name and the
  footer credit use the fork's own name instead of the upstream mark.
- `apps/web/public/logo.png`, `apps/web/public/brand-lockup.png` — replaced with
  a fork-owned mark, as the trademark policy requires ("give a fork its own name
  and its own logo").

### 2026-12-05

**Product renamed, images and install paths moved to this fork**

- Product name is now **TellerKlar** in every user-visible string: the UI
dictionaries, the five staff catalogs, web and backend copy, the mobile app's
`appName`/display strings/store listings, the `.deb` title and description, the
systemd unit `Description`, and the CasaOS `x-casaos` metadata. The upstream mark
had to go: the trademark policy requires a fork to carry its own name.

  Deliberately **not** renamed, because each is an external contract:
  `OrderRestroNative` (the mobile app's JS bridge global), the
  `X-OrderRestro-Event` / `-Delivery` / `-Signature` webhook headers, the
  `com.nodedr.orderrestro` app id and Java package paths, and the Debian package
  name, systemd unit name, `/etc/nodedr-orderrestro/` paths and compose project
  name — renaming those would install a second product beside an existing one
  instead of upgrading it. AGPL attribution (`based on Nodedr OrderRestro`,
  `Licence: same as TellerKlar`) is unchanged.

- `apps/web/lib/fork.ts` — `sourceUrl`/`sourceLabel`/`issuesUrl` pointed at the
  repository's pre-rename name, which 404s. The §13 source offer in Settings was
  therefore broken. Both the repo and its `/issues` now answer 200.

- **Images and updates now come from this fork, not upstream.**
  `docker-compose.yml`, `casaos/docker-compose.yml`, `packaging/deb/docker-compose.yml`,
  `mobile/demo/docker-compose.yml`, `scripts/demo/up.sh`, `mobile/demo/up.sh` use
  `ghcr.io/chrisadm-de/tellerklar-restaurant-pos-*`.
  `apps/backend/src/system/update.service.ts` checks this fork's repo and images,
  so the in-app updater can no longer pull an upstream release over this fork.

- `packaging/deb/install-linux.sh`, `scripts/quickstart.sh`, `scripts/quickstart.ps1`
  cloned/downloaded from the upstream repository; they now use this fork. CasaOS
  pinned `:1.47.8`, a tag that does not exist in this fork's GHCR namespace and
  would fail the pull — it now uses `:edge`, the only tag published today.

- `README.md` rewritten for this fork: install table, one-line/one-click/manual
  install, support section and commercial-licence section no longer point at the
  upstream sales site or the Play/Microsoft Store listings. The inherited release
  notes are labelled as upstream's. `docs/assets/hero-animated.svg` and
  `install-animated.svg` carry the new name.

- `mobile/capacitor.config.json` — `appName` only.

Verified: 850 backend unit tests, 142 web tests, 21 mobile tests, `tsc --noEmit`
in both apps, ESLint clean in both, and the full CI run on GitHub
(typecheck, lint, unit, build, backend e2e against real Postgres 16, XRechnung
KoSIT validation, mobile offline layer).

### 2026-12-06

**Greek myDATA module removed**

- `apps/backend/src/modules/mydata/` deleted (service, controller, module,
  spec, ESC/POS patch note, schema fragment, README). The fork targets Germany;
  the module only ran behind `MYDATA_ENABLED`, which no deploy file — root
  compose, CasaOS, deb compose, `.env.example`, deb env — ever set.
- `orders.service.ts` no longer calls it at checkout or on refund;
  `MyDataModule` removed from `app.module.ts` and `orders.module.ts`.
- `MyDataReceipt` and both enums (`MyDataReceiptStatus`, `MyDataDocumentType`)
  removed from `schema.prisma`. Their two migrations were withdrawn and
  `20261206230000_drop_mydata_receipt` drops the table and types with
  `IF EXISTS`, so a database built from the current chain is unaffected while
  one that still had the table gets cleaned up.
- **Data was discarded deliberately** (owner's decision, variant B): any sandbox
  MARKs in `MyDataReceipt` are gone. `prisma migrate deploy` still works on a
  database that already recorded the withdrawn migrations; only `migrate
  dev`/`status` will report them as missing locally.
- Docs: `docs/DSGVO-TOMS.md` no longer lists `MyDataReceipt` as a fiscal record
  or myDATA as a branch guard; the fiskaltrust-de comments that described the
  German module as "mirroring myDATA" now stand on their own.

**Accounting and fiscal fixes**

- Journal export: a petty-cash voucher debits the box before approval, so a
  PENDING voucher with a ledger row is now booked; a PENDING till expense (cash
  not yet out) still is not.
- GST report: an itemised return now reverses only the returned item's rate
  bucket instead of one order-wide ratio that cut unrelated rates.
- B2B invoice receipts absorb line-rounding drift on the largest line so the
  charge-item sum matches the receivable.
- Petty-cash amount fields accept a comma decimal separator.

**Deploy and CI**

- `UPDATER_TOKEN` is required (fail-closed) in the root compose and CasaOS, and
  the deb package ships the updater service it was missing.
- `docker-publish.yml` refuses to repoint `:edge` from a non-master dispatch;
  CasaOS `x-casaos.version` was 1.39.2 against 1.47.8 release notes.
- The Cashfree webhook test read the clock twice, so it flaked when the
  millisecond ticked between signature and header; now one clock read.
- B2B invoices tab translated in all five staff languages (21 new keys each).

Verified: backend 863 unit tests, `tsc --noEmit` and ESLint clean across
`apps/backend/src`; web typecheck and ESLint clean; staff-catalog parity guard
passes; full migration chain applied against a throwaway Postgres 16 with no
schema drift; CI green on `5fffe98`.

## Unchanged from upstream

- `LICENSE` — the AGPL-3.0 text is byte-identical to the canonical version from
  gnu.org; only the upstream copyright header at the top is kept, as required.
- `NOTICE`, `COPYRIGHT`, `COMMERCIAL-LICENSE.md`, `TRADEMARK_POLICY.md` —
  upstream notices, kept unchanged.

**Images renamed to `tellerklar-{backend,web,updater}`**

- The published GHCR image names still carried the upstream mark even after the
  rebrand. Renamed in one commit (`a7c8726`): the `docker-publish.yml` matrix,
  every compose `image:` reference (root, CasaOS, deb, mobile demo),
  `scripts/demo/up.sh`, `mobile/demo/up.sh`, the updater's anonymous
  tag-existence check (`update.service.ts`), the `updater/server.js` doc comment
  and the CasaOS README (which still directed installers to `raktim94` images).
- Internal compose `container_name`/`hostname` aliases and the `nodedr-orderrestro`
  Debian package naming are untouched: they are install-system contracts, not
  registry names, and stay consistent among themselves.
- Proven by Run `47624984702`: all six builds and all three multi-arch merges
  succeeded, and `ghcr.io/chrisadm-de/tellerklar-{backend,web,updater}` serve
  `:edge` and `:sha-a7c8726` for `amd64` and `arm64` (verified by anonymous
  pull). The transitional `tellerklar-restaurant-pos-*` packages from the
  pre-rename phase remain pullable.

## Not yet done

- DSFinV-K export (German audit data export).
- Queue-start receipt and daily-closing receipt wiring.
- The fork publishes no Google Play, Microsoft Store or CasaOS app-store listing;
  the README says so instead of linking upstream's.
- `logo.png` and `brand-lockup.png` were replaced in the fork-identity commit but
  are derivatives of the upstream assets; a genuinely independent mark is still
  worth making.
- No release tag has been pushed, so this fork has only `:edge` and `:sha-*`
  images. CasaOS and the `.deb` installer will pin real version tags once a
  `v*` tag exists.
- The German fiscal work (KassenSichV, XRechnung, DSFinV-K) and the de/fr/it/es/pt
  catalogs are recorded in the dated entries above; `README.md` still describes
  the upstream feature set.
