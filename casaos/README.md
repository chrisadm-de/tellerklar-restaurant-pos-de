# TellerKlar on CasaOS / ZimaOS

This directory holds the app store manifest and assets that let TellerKlar
install as a one-click app on [CasaOS](https://casaos.io) and
[ZimaOS](https://zimaspace.com) (ZimaOS uses the identical `x-casaos`
compose schema).

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | The app manifest itself — standard Compose plus a top-level `x-casaos:` block CasaOS reads to render the store listing and install form. |
| `icon.png` | 512×512 square app icon. |
| `thumbnail.png` | 1024×1024 store-listing banner. |
| `screenshot-1.png` … `screenshot-3.png` | POS, Kitchen Display, and Tables — the same images used in the main [README](../README.md). |

## Install it right now (before official app store approval)

CasaOS and ZimaOS can both install directly from a compose file URL — you
don't need to wait for this to land in the official app store:

1. In CasaOS/ZimaOS, go to **App Store → + (top right) → Install a customized app** (CasaOS) or the equivalent **Custom Install / Install via Compose** option in ZimaOS.
2. Paste this URL (or the raw file contents):

   ```
   https://raw.githubusercontent.com/Raktim94/nodedr-restaurant-pos/master/casaos/docker-compose.yml
   ```

3. **Before starting the app**, change the placeholder Postgres password in
   the install form (it must match identically between the `postgres`
   service's `POSTGRES_PASSWORD` and the `backend` service's `DATABASE_URL`).
   Leaving the shipped placeholder is not safe beyond a quick local trial.
   There is no `JWT_SECRET` field: the app generates one itself on first boot.
4. Install. CasaOS pulls the pre-built
   `ghcr.io/raktim94/nodedr-restaurant-pos-backend` and `...-web` images —
   there is no build step, so it works even though CasaOS never touches
   this repo's source.
5. Open it from the CasaOS dashboard, or go straight to
   `http://<your-casaos-box>:1995`. Open `/signup` to create the restaurant
   account. First-run setup asks for a **setup token** so a stranger who finds
   the address cannot claim your server: open the app's **Logs** in CasaOS
   (backend container) and copy the token from the `FIRST-RUN SETUP TOKEN`
   box, or read `/DATA/AppData/nodedr-restaurant-pos/state/setup-token`. It is
   deleted when the first owner is created, and sign-up then stays closed.
   To choose your own token, add a `SETUP_TOKEN` environment variable
   (16+ characters) to the backend before first start.

Your data (Postgres database + uploaded images) persists at
`/DATA/AppData/nodedr-restaurant-pos/` on the CasaOS box, following the same
convention CasaOS's own backup/restore UI expects for every other app.

## Why three containers

Unlike sibling project [nodedr-pos](https://github.com/Raktim94/nodedr-pos)
(SQLite, two containers), this app uses Postgres for concurrency across
500+ tables/100+ staff — see the main [ARCHITECTURE.md](../ARCHITECTURE.md).
The manifest declares `main: web` since that's the browsable service;
`postgres` and `backend` are helper containers CasaOS never opens directly.

The backend **generates a random `JWT_SECRET` on first boot and persists it**
to the `/data/state` volume, so the manifest does not expose one. The Postgres
password is the only secret you set: the manifest ships an obvious placeholder
(called out in `tips.before_install` and the env's `description`) because a
static compose file has no equivalent of `install.sh`'s `openssl rand -hex`
step. The repo-root `docker-compose.yml` still requires `JWT_SECRET` explicitly
(hard `:?required` failure if unset).

## Publishing new image versions

`docker-compose.yml` here pins exact image tags (CasaOS requires pinned,
not `:latest`, tags). To publish a new version:

1. Bump the version everywhere it's referenced — the two `image:` tags in
   this file, `version:` and `update_at:` under `x-casaos:`, and
   `release_notes.en_US`.
2. Run the **Publish Docker images** workflow
   (`.github/workflows/docker-publish.yml`) via `workflow_dispatch` with
   that version, or just push to `master` — it also tags a build from the
   latest git tag automatically. It builds both images for `linux/amd64`
   **and** `linux/arm64` (a lot of CasaOS/ZimaOS boxes are ARM SBCs) and
   pushes them to **GHCR**, authenticated with the automatic
   `secrets.GITHUB_TOKEN` — no manually-created registry credential needed,
   same as sibling project nodedr-pos.
3. Confirm both new tags exist at
   `ghcr.io/raktim94/nodedr-restaurant-pos-backend` and
   `ghcr.io/raktim94/nodedr-restaurant-pos-web` before updating this file —
   CasaOS installs will fail outright if the pinned tag doesn't exist yet.
4. **First publish only:** GHCR packages default to private even when
   pushed from a public repo — a CasaOS install on someone else's box would
   get an auth error pulling a private image. Check/set visibility to
   Public once under each package's own Settings on GitHub
   (`github.com/Raktim94?tab=packages` → the package → Package settings →
   Change visibility). Not needed again on later pushes to the same package.

## Submitting to the official CasaOS App Store

This manifest is written to be usable as-is (see "Install it right now"
above) and is also submission-ready, but submitting the actual pull request
to
[`IceWhaleTech/CasaOS-AppStore`](https://github.com/IceWhaleTech/CasaOS-AppStore)
is a deliberate, separate step — not done as part of preparing this
manifest, since it's a one-way action against someone else's public repo.
When you're ready:

1. Fork `IceWhaleTech/CasaOS-AppStore` and add a new
   `Apps/TellerKlar/` directory containing this directory's
   `docker-compose.yml`, `icon.png`, `thumbnail.png`, and the
   `screenshot-*.png` files.
2. Update the `icon:`, `thumbnail:`, and `screenshot_link:` URLs in the
   copied `docker-compose.yml` to point at the CasaOS-AppStore repo instead
   of this one, following the same jsdelivr CDN pattern every other app in
   that store uses:
   ```
   https://cdn.jsdelivr.net/gh/IceWhaleTech/CasaOS-AppStore@main/Apps/TellerKlar/icon.png
   ```
3. Open the PR against `IceWhaleTech/CasaOS-AppStore`. Their own
   `CONTRIBUTING.md` documents the current review checklist — re-check it
   at submission time, since it can change independently of this file. CI
   there pulls/inspects the actual image digests referenced in the compose
   file, so the Docker Hub images must already be live (step above) before
   opening the PR.

Only `en_US` is filled in for the multi-locale fields (`title`, `tagline`,
`description`, `release_notes`) — every real app in the store also
supports more locales, but translating into them is a separate, ongoing
effort best done post-submission rather than guessed at here.
