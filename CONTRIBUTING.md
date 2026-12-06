# Contributing to TellerKlar

First off — thank you for considering a contribution. This is a young,
fast-moving project (Phases 0-3 of a 20-module scope are done; see
[`ROADMAP.md`](./ROADMAP.md)), which means two things for you as a
contributor: there's a lot of surface area to help with, and the project
docs are the actual source of truth, updated every session — read them
before you read the code.

This guide covers environment setup, the non-negotiable conventions the
codebase already leans on, and the process for issues/PRs/discussions. If
anything here is out of date, trust [`PROJECT.md`](./PROJECT.md) and
`git log` over this file, and please open a PR fixing the drift.

## Table of contents

- [Code of Conduct](#code-of-conduct)
- [Before you start](#before-you-start)
- [Development setup](#development-setup)
- [Project structure](#project-structure)
- [Conventions that are not optional](#conventions-that-are-not-optional)
- [Design bar](#design-bar)
- [Making a change](#making-a-change)
- [Commit messages](#commit-messages)
- [Opening a pull request](#opening-a-pull-request)
- [Reporting bugs](#reporting-bugs)
- [Proposing features / architecture changes](#proposing-features--architecture-changes)
- [Questions & discussion](#questions--discussion)

## Code of Conduct

This project follows the [Contributor Covenant](./CODE_OF_CONDUCT.md). By
participating, you agree to uphold it. Report unacceptable behavior to
**mail@raktimranjit.com**.

## Maintainers & copyright

See [`MAINTAINERS.md`](./MAINTAINERS.md) — Raktim Ranjit is the lead
maintainer; project copyright is held jointly by
[Nodedr Infotech Private Limited](https://www.nodedr.com/) and Raktim
Ranjit. By submitting a PR, you agree your contribution is licensed under
the same [AGPL-3.0](./LICENSE) as the rest of the project; you retain
copyright on your own contribution. Only submit code you wrote or have the
right to license under the AGPL-3.0, and keep third-party notices intact. The
names and logos are covered separately by [`TRADEMARK_POLICY.md`](./TRADEMARK_POLICY.md);
security issues go to [`SECURITY.md`](./SECURITY.md), not public issues.

## Before you start

Read, in this order:

1. [`PROJECT.md`](./PROJECT.md) — what this is, the non-negotiable product
   principles, the full 20-module scope, and current status. This is the
   source of truth; don't silently re-litigate a decision recorded here —
   if you think it's wrong, open a discussion (see below) and update it.
2. [`ARCHITECTURE.md`](./ARCHITECTURE.md) — tech stack and, more
   importantly, *why* each choice was made (NestJS over Express, Postgres
   over the originally-specced SQLite, the offline/multi-branch sync
   model stated honestly). Reading the rationale saves you from proposing
   something already considered and rejected for a documented reason.
3. [`ROADMAP.md`](./ROADMAP.md) — the phased build plan and living TODO.
   Checkboxes here (and `git log`) are the ground truth for what's
   actually done vs. planned — trust them over prose elsewhere.
4. [`DESIGN_SYSTEM.md`](./DESIGN_SYSTEM.md) — visual language, tokens,
   component inventory, and the acceptance bar for UI work ("a screen
   that looks like a generic admin template is not done").

## Development setup

**Prerequisites:** Node.js 22+, [pnpm](https://pnpm.io), Docker (for
Postgres, or the whole stack), and a Postgres instance if not using
Docker for it.

### Option A — full stack via Docker

```bash
git clone https://github.com/Raktim94/nodedr-restaurant-pos.git
cd tellerklar-restaurant-pos
cp .env.example .env                 # edit JWT_SECRET / POSTGRES_PASSWORD for anything beyond local dev
docker compose up -d --build
docker exec tellerklar-restaurant-backend npx ts-node prisma/seed.ts   # first run only — demo data + login
```

Open <http://localhost:1995> and sign in with `owner@demo.local` /
`Password123!` (seeded demo account — never use this in a real
deployment). The backend API and Swagger docs (`/api/docs`) are reachable
only through the web app's `/api` proxy, matching `nodedr-pos`'s pattern —
they are not published directly to the host.

### Option B — local dev (apps run on the host, Postgres in Docker)

```bash
pnpm install
docker compose up -d postgres                               # just the DB
cp apps/backend/.env.example apps/backend/.env               # point DATABASE_URL at your Postgres
pnpm --filter @tellerklar-restaurant/types build
(cd apps/backend && pnpm exec prisma migrate dev && pnpm exec prisma db seed)
pnpm dev   # runs backend (:4001) and web (:1995) together via Turborepo
```

### Before opening a PR, locally run

```bash
pnpm lint
pnpm typecheck
pnpm build
```

CI is [`.github/workflows/ci.yml`](.github/workflows/ci.yml). It runs on every
pull request and on pushes to `master`: dependency audit, shared-types build,
Prisma migrate + seed, typecheck, lint (never autofixes), backend unit and
e2e tests, a backend build with a runtime-dependency check, web unit tests and
build, and the mobile/updater tests. A PR must be green there. Run `lint`,
`typecheck` and `build` locally first to save a round trip.

## Project structure

```
apps/backend    NestJS API — REST (/api/v1), Swagger at /api/docs, Socket.IO gateways
apps/web        Next.js — back-office, POS, KDS, public QR-ordering site
packages/types  Shared Zod schemas / TS types (DTOs) used by both apps
docker/         Container assets
docs/           Screenshots and supplementary docs
```

Each backend domain is its own NestJS module
(`apps/backend/src/modules/<domain>`) with its own controllers, services,
and DTOs, wired together at `AppModule`. Adding a new domain means adding
a module, not threading new routes through a shared app — see
`ARCHITECTURE.md` for why.

## Conventions that are not optional

These are documented, previously-learned-the-hard-way rules (some
inherited from this project's sister repo, `nodedr-pos`, which hit these
bugs in production). PRs that violate them will be asked to change before
merge, regardless of otherwise-good code:

- **Server-authoritative money.** All pricing, tax, discount, and loyalty
  math is computed server-side — never trust a total/amount from the
  client. Menu prices are tax-inclusive; GST/VAT is backed out, never
  added on top (see `apps/backend/src/modules/orders/pricing.ts`).
- **Round, then `set` — never DB-side `increment`.** Any running money
  balance (loyalty points, gift card balance, wallet credit) is updated
  via a rounded read-modify-write `set`. `increment` on a Float column
  drifts over many transactions — this is a real bug this project
  inherited a lesson from, not a style preference.
- **One Zod schema per DTO, shared.** Validation schemas live in
  `packages/types` and drive both the NestJS `ZodValidationPipe` and the
  frontend's `react-hook-form` resolvers. Don't hand-roll a parallel
  frontend-only or backend-only shape for something that already has a
  shared schema.
- **RBAC via decorator, never a hardcoded role check.** Every
  permission-gated action uses `@Auth('permission.key')`
  (JwtAuthGuard + PermissionsGuard combined). If the permission you need
  doesn't exist yet, add it to the seeded permission list — don't branch
  on `user.role === 'owner'` in business logic.
- **Realtime via the gateway + hook, not polling.** `RealtimeGateway`
  (Socket.IO) pushes KOT/table/order events into a per-branch room; the
  frontend's `useRealtime` hook invalidates the matching TanStack Query
  cache. If you need a screen to update live, wire into this pattern
  rather than adding a `setInterval` poll.

## Design bar

This is explicitly not "POS-ugly": every screen is held to the same bar
as Stripe Dashboard, Linear, Notion, Vercel, Shopify Admin — see
`DESIGN_SYSTEM.md` for tokens, type scale, component inventory, and
per-surface notes (POS trades some spaciousness for speed/density on
purpose; KDS type sizes are larger because it's read from across a
kitchen). If a UI contribution looks like a generic admin template, it's
not done yet, regardless of whether it works. WCAG AA is the accessibility
floor — keyboard-navigable everywhere, visible focus states, especially
on POS/KDS screens used under time pressure.

## Making a change

1. Fork the repo and create a branch off `master`:
   `git checkout -b feat/short-description` (or `fix/`, `docs/`, `chore/`
   as appropriate).
2. Keep the change scoped. A bug fix doesn't need a drive-by refactor; a
   new module doesn't need to also restyle an unrelated screen. Smaller
   PRs get reviewed faster.
3. If your change touches a money, RBAC, or realtime path, re-read the
   relevant rule above and say in the PR description how you satisfied it.
4. Update the relevant doc in the same PR: check off the matching item in
   `ROADMAP.md` if you closed a roadmap item, or note a scope-cut /
   deviation there if you took a different approach than planned — this
   repo's convention is to record deviations inline rather than let docs
   silently drift from the code.

### Staff interface translations

The language picker applies to dashboard pages and dialogs. Use `useI18n().t` for
staff-facing labels. New staff messages use their English copy as the key, with matching
entries in `apps/web/lib/i18n/staff/{es,fr,it,pt}.json`. Translate a whole message with named
placeholders so each language can place the values naturally. For example,
`t("Table {number}", { number: table.number })` displays the table number in each language.
Use `useStaffFormat()` for displayed dates, amounts and predefined status or role labels.
Keep customer-entered text, stored identifiers and form values in their original form.

**Localization is a merge requirement.** New or changed user-facing copy must be
covered in every supported language: English, Spanish, French, Italian and Brazilian
Portuguese. A feature is not ready to merge if its labels, validation errors or recovery
instructions restore a partially translated interface. An English sentence passed to
`t(...)` is a valid source key only when its translations are present; passing an
arbitrary server or library error to `t(...)` does not make that error translatable.

- Public setup messages belong in `apps/web/lib/i18n/dictionaries/{en,es,fr,it,pt}.json`.
  Map stable API error codes to keys, support older server responses where needed, and
  use a translated fallback for unknown errors.
- Map structured validation issues to reviewed messages. Do not display raw Zod prose
  or regular expressions. Store the message key in state so an already visible error
  follows a language change.
- The standalone POS has no React translation provider. Its menu-reconciliation
  catalog is `mobile/www/pos/lib/menu-match-i18n.js`; add all five translations there.
  Resolve messages at display time from structured errors or saved refusal data.
  Preserve dish names and escape interpolated values at the HTML boundary.
- Check error, empty and retry states as well as the successful path. Include focused
  regression tests and before/after screenshots for the affected languages. Catalog
  parity checks alone cannot detect a new message that bypasses translation entirely.

Focused regression commands for signup errors, allergen settings and offline menu matching:

```bash
node --test --no-warnings apps/web/lib/localized-errors.test.ts apps/web/lib/staff-i18n.test.ts
pnpm --filter backend exec jest --runInBand signup-errors.spec.ts
node --test mobile/www/pos/lib/local.test.mjs mobile/www/pos/lib/menu-match-i18n.test.mjs
```

With a running web build, `apps/web/e2e/i18n-regressions.mjs` exercises all three flows
in all five languages using synthetic API and IndexedDB fixtures. Set `STAFF_URL` to
the local web URL, `CHROME` to Chrome's executable and make `playwright-core` available
on `NODE_PATH`. Optional `SHOTS` writes screenshots outside the repository. For
baseline evidence only, `MOBILE_ROOT` can select an older mobile copy and
`BASELINE_CAPTURE=1` submits the allergen form directly: the old save button did not
submit it. The normal test uses the actual save button and must pass every assertion.

## Commit messages

Commits follow [Conventional Commits](https://www.conventionalcommits.org/).
The subject line says *what kind of change* and *what it does*; the body
says *why* — the diff already shows the how.

```
<type>(<optional scope>): <imperative summary, lower case, no full stop>

<body: why this change, what you considered, what it does not cover>

Closes #123
```

**Types:** `feat` (new behaviour), `fix` (bug fix), `perf`, `refactor`,
`docs`, `test`, `build`, `ci`, `chore`, `revert`. Add `!` before the colon for
a breaking change (`feat(api)!: ...`). Scopes are optional and free-form
(`web`, `backend`, `mobile`, `reports`, `sync`, `i18n`, ...).

Good:

```
fix(orders): round loyalty balance with a read-modify-write set

Running balance was updated with a DB-side increment on a Float column,
which compounds rounding error over many transactions. Switched to a
rounded set, matching the rule inherited from nodedr-pos.

Closes #88
```

```
feat(i18n): add Italian across staff, guest ordering and setup
perf(reports): group sales-daily in SQL instead of in memory
```

Not accepted:

```
update                         # no type, says nothing
fix stuff                      # no type separator, no detail
feat: Added new things.        # vague, past tense, full stop
WIP / wip / fixup! / squash!   # tidy these away before review
```

Rules, checked automatically on every pull request (`commit-check` workflow):

- Every commit subject and the PR title match `type(scope): summary`.
- Subject is 100 characters at most; aim for 72 or fewer.
- No `WIP`, `fixup!` or `squash!` commits. Rebase them away.
- One logical change per commit. A fix and an unrelated reformat are two commits.

Optional: `git config commit.template .gitmessage` pre-fills this format.

## Opening a pull request

**Which pull requests we want**

- Bug fixes with a way to reproduce them, and a test that fails without the fix.
- Features that are on [`ROADMAP.md`](./ROADMAP.md) or already agreed in an
  issue. For anything bigger than a few files, open an issue first and wait
  for a yes, so you do not build something we will not merge.
- Translations, accessibility fixes, performance fixes with numbers, docs.
- Small and focused: one concern per PR. A PR that mixes a feature, a
  refactor and a restyle will be asked to split.

**Which we will close or send back**

- No description, or the template left empty.
- Unrelated changes bundled in (formatting sweeps, lockfile churn, drive-by renames).
- Breaks a rule in [Conventions that are not optional](#conventions-that-are-not-optional)
  (client-trusted money, hardcoded role checks, polling instead of realtime).
- Adds a dependency, a migration, or a new network call without saying why.
- Failing CI, or commits that do not follow [Commit messages](#commit-messages).

**What you do**

- Target the `master` branch, from a branch named `feat/`, `fix/`, `docs/` or `chore/...`.
- Fill in the PR template: what changed, why, how you tested it.
- Run `pnpm lint && pnpm typecheck && pnpm build` and the tests for what you touched.
- Screenshots or a short clip for anything touching `apps/web` or `mobile`.
- Link the issue it closes (`Closes #123`).
- Keep the branch up to date with `master` by rebasing, not merge commits.

**When we merge**

A PR is merged only when all of these are true:

1. CI is green (`CI` and `commit-check`).
2. Every commit follows the commit format. We merge your commits as written,
   so a bad commit is fixed by you (`git rebase -i`, then force-push), not
   rewritten by us.
3. The change is scoped, tested, and the checklist in the template is honest.
4. A maintainer has reviewed it and every review comment is resolved.
5. Docs are updated in the same PR (`ROADMAP.md` checkbox, feature docs).

If a PR has some good commits and some bad ones, we ask for a rebase rather
than merging the bad ones. Expect review comments that cite the conventions
above by name. That is not personal; it is the bar every change, including
the maintainer's own, meets.

### How your pull request is handled

- Pull requests are merged as you wrote them, so your commits and your name stay in the history. A maintainer will not copy your change into a new commit under another name.
- If something needs to change before merging, the maintainer comments on the pull request, or pushes a fix to your branch (maintainer edits are on by default). You can always say no.
- If a pull request is declined, it is closed with the reason in a comment.

## Reporting bugs

Open an issue with:

- What you expected vs. what happened.
- Repro steps (exact — "click X, then Y" beats "sometimes breaks").
- Whether it's Docker or local dev, and your Node/pnpm/Postgres versions.
- Logs/screenshots if the bug is visual or server-side.

Money-correctness and RBAC bugs (a permission that doesn't actually gate
an action, a total that doesn't match line items) are treated as high
priority — call that out explicitly in the issue title.

## Proposing features / architecture changes

The 20-module scope in `PROJECT.md` is the north star, sequenced by
`ROADMAP.md` — before proposing a new module or a different sequencing,
check both; there's a good chance the tradeoff is already discussed
there. For anything that changes an already-recorded decision (e.g.
database choice, auth model, sync strategy in `ARCHITECTURE.md`), open a
GitHub Discussion or an issue tagged `discussion` laying out:

1. What's recorded today and why (link the doc section).
2. What you're proposing instead, and what changes as a result.
3. What it costs to change now vs. later.

Small, additive proposals (a new report, a new permission, a new
integration) can just be a normal feature-request issue or straight to a
PR.

## Questions & discussion

Use [GitHub Discussions](https://github.com/Raktim94/nodedr-restaurant-pos/discussions)
for "how do I…" / "why does X work this way" / general chat. Use Issues
for concrete bugs and feature requests. Keep architecture debates in
Discussions or a tagged issue rather than scattered across PR comments,
so the reasoning is findable later instead of buried in a merged PR's
history.
