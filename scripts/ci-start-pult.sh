#!/usr/bin/env bash
# Starts a local Пульт for GitHub Actions. Generates its own panel password.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ -n "${PULT_URL:-}" && "${PULT_URL}" != "http://127.0.0.1:3000" ]]; then
  echo "This workflow starts its own Пульт. Leave workflow inputs empty." >&2
  exit 1
fi

npm ci
PASSWORD="$(openssl rand -hex 16)"
echo "::add-mask::${PASSWORD}"
export PULT_LOCAL_PANEL_PASSWORD="$PASSWORD"
export PULT_PANEL_PASSWORD="$PASSWORD"
export PULT_URL="http://127.0.0.1:3000"
{
  echo "PULT_LOCAL_PANEL_PASSWORD=${PASSWORD}"
  echo "PULT_PANEL_PASSWORD=${PASSWORD}"
  echo "PULT_URL=${PULT_URL}"
} >> "${GITHUB_ENV}"

npm run build
npm run start -- --hostname 127.0.0.1 --port 3000 > /tmp/pult.log 2>&1 &
for _ in $(seq 1 60); do
  if curl -sf http://127.0.0.1:3000/login >/dev/null; then
    break
  fi
  sleep 2
done
if ! curl -sf http://127.0.0.1:3000/login >/dev/null; then
  cat /tmp/pult.log
  exit 1
fi

node scripts/e2e-auth.mjs
node scripts/e2e-session.mjs
node scripts/e2e-isolation.mjs
