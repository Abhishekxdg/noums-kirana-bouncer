#!/usr/bin/env bash
set -euo pipefail

FB_DIR="/tmp/forkbase"
mkdir -p "$FB_DIR"
cd "$FB_DIR"

export FORKBASE_LISTEN="0.0.0.0:${PORT:-8080}"
export FORKBASE_DB="chronos"

if [ ! -f "$FB_DIR/forkbase.toml" ]; then
  forkbase init --db chronos </dev/null
fi

echo "[forkbase] starting on ${FORKBASE_LISTEN} (chronos mode)..."
forkbase start &
FB_PID=$!

for i in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:${PORT:-8080}/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

ADMIN_EMAIL="${FORKBASE_ADMIN_EMAIL:?set FORKBASE_ADMIN_EMAIL}"
ADMIN_PASS="${FORKBASE_ADMIN_PASSWORD:?set FORKBASE_ADMIN_PASSWORD}"
printf '%s\n' "$ADMIN_PASS" | forkbase owner --email "$ADMIN_EMAIL" || true
echo "[forkbase] ready (admin: ${ADMIN_EMAIL})"

wait "$FB_PID"
