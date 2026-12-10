#!/usr/bin/env bash
set -euo pipefail

mkdir -p /app/data
export SANDBOX_MCP_TOKEN="${SANDBOX_MCP_TOKEN:?set SANDBOX_MCP_TOKEN}"
export SANDBOX_ADMIN_TOKEN="${SANDBOX_ADMIN_TOKEN:-$SANDBOX_MCP_TOKEN}"

echo "[boot] starting 4 isolated MCP servers on 127.0.0.1:${SANDBOX_PORT:-4100}..."
./node_modules/.bin/tsx src/sandbox/server.ts &

for i in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:${SANDBOX_PORT:-4100}/health" >/dev/null 2>&1; then
    echo "[boot] sandbox MCP healthy"
    break
  fi
  sleep 0.5
done

echo "[boot] starting NOUMS Storefront + Bouncer App on 0.0.0.0:${PORT:-8080}..."
exec ./node_modules/.bin/tsx src/app/server.ts
