# First-run setup, sign-up and search-engine indexing

## The problem this closes
A self-hosted TellerKlar is often put on a domain, tunnel or public IP. Before this change:

- On a server with **no restaurant yet**, anyone who reached `/signup` could claim it and become the owner.
- Once a restaurant existed, `POST /api/v1/auth/register` was already refused (403) unless `ALLOW_PUBLIC_SIGNUP=true`,
  but the check and the create were separate steps (two simultaneous requests could both pass), and the login page still
  showed **Create account** and `/signup` still showed a form that could never succeed.
- Instance pages (login, QR order, kiosk, bills) carried no site-wide `noindex`, so they could appear in Google.

Hiding a button or adding `noindex` does **not** secure a server. The enforcement is on the server; the UI and
`noindex` are layered on top.

## First-time setup (owner)
1. Install (Docker `install.sh`, CasaOS, Ubuntu/Debian `.deb`, Windows MSIX).
2. Open `/signup`. It asks for a **setup token** that only the server operator can read:

| Platform | Where the token is |
|---|---|
| `install.sh` (Docker) | printed at the end of the install; also `docker compose logs backend` or `docker exec tellerklar-restaurant-backend cat /data/state/setup-token` |
| CasaOS / ZimaOS | backend container **Logs** (the `FIRST-RUN SETUP TOKEN` box) or `/DATA/AppData/tellerklar-restaurant-pos/state/setup-token` |
| Ubuntu/Debian `.deb` | `sudo docker exec tellerklar-backend cat /data/state/setup-token` |
| Windows MSIX | `setup-token.txt` in the TellerKlar data folder, next to `backend.env` (**not verified on a real Windows machine yet**) |

3. Enter the restaurant, owner and token. The token file is deleted and the first-run flow is closed permanently.

Details: the token is 192-bit random, stored mode `0600` on the server's state volume, never returned by any API, compared
in constant time, and expires after `SETUP_TOKEN_TTL_HOURS` (default 24; a new one is generated and logged). You may
choose your own with `SETUP_TOKEN` (16+ characters). The first owner is created inside a Postgres advisory lock, so
simultaneous attempts create exactly one restaurant. If the backend cannot store a token it refuses setup rather than
allowing it.

## After setup
- `POST /auth/register` returns 403 for everyone, including with a valid token. `/signup` shows
  *"This TellerKlar installation has already been set up. Please sign in or contact the restaurant administrator for
  access."* with a Sign in link; the login page has no Create account link. If the setup-status call fails, the page
  shows a retry message, never the form.
- Existing installs keep all data and accounts. On start the server only deletes any stale token file. **Upgrade needs
  an image update and a restart; no configuration change.**
- Staff: the **Team** page (owner, or a role allowed to manage staff) creates accounts inside the same restaurant; a
  staff member cannot create a restaurant. Backup, restore, update and sync act on the whole server and are limited to
  the restaurant that set the server up.

## Recovering access without reopening sign-up
Sign-up never reopens. A forgotten staff password is reset by an owner/manager on the **Team** page. If no owner can sign
in (there is no email-based password reset), the operator (who has shell access to the database) resets the owner's password hash directly or restores a backup;
the setup token is not a recovery mechanism.

## Intentional multi-tenant hosting
Set `ALLOW_PUBLIC_SIGNUP=true` (exactly that string) on the backend. It is **off by default and not passed through by any
shipped compose file or installer** - add it to the backend environment yourself. The first restaurant still needs the
setup token; after that strangers can register their own restaurants. You are then running a hosted service: the
database is shared, every new owner gets an OWNER role inside their own restaurant, and server-wide actions stay with the
first restaurant. Existing deliberately configured deployments keep working unchanged.

## Search-engine indexing
The application sends `X-Robots-Tag: noindex, nofollow` on every response (pages, 404s, static files, `/api`, uploads)
and a `<meta name="robots" content="noindex, nofollow">` tag. `robots.txt` deliberately allows crawling - Google must be
able to fetch a page to see its `noindex` - and no sitemap is published. QR ordering, kiosks, bills and tracking still
work normally: `noindex` is a crawler instruction, **not** access control.
This applies to the deployed app only, not the public marketing site.

Check: `curl -sI https://your-domain/login | grep -i x-robots-tag`.
Already-indexed URLs disappear only when the search engine re-crawls (days to weeks). If you own the domain, use
Google Search Console → Removals → New request to hide them sooner, and keep the `noindex` header in place.
If a reverse proxy strips headers, make sure it forwards `X-Robots-Tag` (or add it there too).
