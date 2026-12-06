#!/usr/bin/env bash
# One-click installer for TellerKlar.
#
# Run this from the repo root after cloning:
#   ./install.sh
#
# Generates a .env with random secrets (only if one doesn't already exist),
# builds the backend + web Docker images, starts the stack, and waits for the
# backend to come up (migrations run automatically on container start). Safe
# to re-run any time (after `git pull`, to rebuild) — nothing here overwrites
# an existing .env or destroys existing data.
#
# Pass --demo to also load seed data (a sample restaurant, menu, and a
# owner@demo.local login) for trying the app out. Without it, sign up your
# own restaurant at /signup using the one-time setup token this script prints
# — no demo data is created.

set -euo pipefail

usage() {
  printf '%s\n' 'Usage: ./install.sh [--demo] [-h|--help]' \
    '  --demo      Load the sample restaurant after the app is ready.' \
    '  -h, --help  Show this help and exit.'
}

show_help=false
load_demo=false
for arg in "$@"; do
  case "$arg" in
    --demo) load_demo=true ;;
    -h|--help) show_help=true ;;
    *)
      printf 'Unknown argument: %s\n' "$arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done
if [ "$show_help" = true ]; then
  usage
  exit 0
fi
cd "$(dirname "${BASH_SOURCE[0]}")"

# --- 1. Check prerequisites -------------------------------------------------
# Docker Engine must be installed and the `docker compose` plugin available
# (it ships by default with current Docker Desktop / Docker Engine). See
# "Installing Docker" in README.md for per-OS one-liners if this fails.
if ! command -v docker >/dev/null 2>&1; then
  echo "Error: Docker is not installed." >&2
  echo "See 'Installing Docker' in README.md, or https://docs.docker.com/get-docker/ — then re-run this script." >&2
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Error: the 'docker compose' plugin was not found." >&2
  echo "Update Docker Desktop/Engine to a version that bundles Compose v2." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Error: Docker is installed but not running, or your user can't talk to it." >&2
  echo "Start Docker, and on Linux add your user to the 'docker' group (or re-run with sudo)." >&2
  exit 1
fi

# The readiness check below uses curl.
if ! command -v curl >/dev/null 2>&1; then
  echo "Error: curl is required (used to wait for the app to come online). Install it and re-run." >&2
  exit 1
fi

# --- 2. Generate .env if one doesn't exist already --------------------------
# A one-click install can't ask you to hand-edit JWT_SECRET/POSTGRES_PASSWORD
# first (docker-compose.yml has no insecure default for either — it fails
# loudly instead), so generate real random values here. Never overwrites an
# existing .env, so re-running this script is safe.
if [ ! -f .env ]; then
  echo "No .env found — generating one with random secrets..."
  if command -v openssl >/dev/null 2>&1; then
    jwt_secret="$(openssl rand -hex 32)"
    pg_password="$(openssl rand -hex 16)"
    updater_token="$(openssl rand -hex 24)"
  else
    jwt_secret="$(head -c48 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c64)"
    pg_password="$(head -c24 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c32)"
    updater_token="$(head -c32 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c48)"
  fi
  cat > .env <<EOF
POSTGRES_PASSWORD=${pg_password}
JWT_SECRET=${jwt_secret}
UPDATER_TOKEN=${updater_token}
FRONTEND_ORIGIN=http://localhost:1995
HOST_PORT=1995
COOKIE_SECURE=false
EOF
  echo ".env created with generated POSTGRES_PASSWORD, JWT_SECRET and UPDATER_TOKEN."
fi

# --- 3. Build the images and start the stack --------------------------------
echo "Building TellerKlar images and starting the stack (this can take a few minutes on first run)..."
docker compose up -d --build

# --- 4. Wait for the app to report healthy ----------------------------------
# The backend container's own start command runs `prisma migrate deploy`
# before it starts listening, so a 200 here means migrations already applied.
# Ask Compose for the actual host binding, which can differ from HOST_PORT in .env.
web_binding="$(docker compose port web 3000 2>/dev/null || true)"
web_port="${web_binding##*:}"
if [ -z "$web_port" ]; then
  # Let Compose resolve shell overrides, .env quoting and interpolation.
  if ! web_port="$(docker compose config --environment 2>/dev/null | sed -n 's/^HOST_PORT=//p')"; then
    # Older Compose versions lack --environment. Support the installer's plain KEY=value file.
    web_port="${HOST_PORT-$(sed -n 's/^HOST_PORT=//p' .env | tail -n 1)}"
  fi
  web_port="${web_port:-1995}"
fi
web_url="http://localhost:${web_port}"

echo "Waiting for the app to come online..."
ready=false
deadline=$((SECONDS + 90))
while :; do
  remaining=$((deadline - SECONDS))
  if (( remaining <= 0 )); then break; fi
  # A stalled request gets at most five seconds, including the time spent connecting.
  probe_timeout=$((remaining < 5 ? remaining : 5))
  if curl -sf --max-time "$probe_timeout" "$web_url/api/health" >/dev/null 2>&1; then
    ready=true
    break
  fi
  if (( SECONDS < deadline )); then sleep 1; fi
done

if [ "$ready" != "true" ]; then
  echo "Warning: the app didn't respond within 90s. Check the logs with:" >&2
  echo "  docker compose logs" >&2
  exit 1
fi

# --- 5. Load demo data (only if --demo was passed) --------------------------
# seed.ts is upsert-based throughout, so this is safe to run on every install/
# re-install without duplicating or clobbering anything.
if [ "$load_demo" = true ]; then
  echo "Loading demo data (restaurant, menu, staff logins)..."
  docker exec tellerklar-restaurant-backend npx ts-node prisma/seed.ts
fi

# --- 6. Done -----------------------------------------------------------------
echo ""
echo "TellerKlar is up and running."
echo "Open $web_url"
if [ "$load_demo" = true ]; then
  echo "Sign in with the demo account: owner@demo.local / Password123!"
  echo "(demo account — change the password or remove it before real use)"
else
  echo "Create your restaurant account at $web_url/signup"
  # First-run setup needs a token only the server operator can read, so a stranger who finds this
  # address cannot claim the server. It is stored on the server and printed once in the backend log.
  setup_token="$(docker exec tellerklar-restaurant-backend cat /data/state/setup-token 2>/dev/null | tr -d '[:space:]' || true)"
  if [ -n "$setup_token" ]; then
    echo "Setup token (enter it on that page; keep it private): $setup_token"
  else
    echo "If the page asks for a setup token, read it with: docker compose logs backend | grep -A2 'SETUP TOKEN'"
  fi
fi
