#!/usr/bin/env bash
set -euo pipefail

FB_DIR="/tmp/forkbase-server"
mkdir -p "$FB_DIR" /app/data

if [ ! -f "$FB_DIR/forkbase.toml" ]; then
  echo "[boot] initializing Forkbase (chronos mode)..."
  (cd "$FB_DIR" && ADMIN_PASS="${FORKBASE_ADMIN_PASSWORD:-$(node -e 'console.log(require("crypto").randomBytes(12).toString("hex"))')}"; printf "%s\n%s\n%s\n" "${FORKBASE_ADMIN_EMAIL:-admin@example.com}" "$ADMIN_PASS" "$ADMIN_PASS" | forkbase init --db chronos)
fi

echo "[boot] starting Forkbase server..."
(cd "$FB_DIR" && forkbase start) &

for i in $(seq 1 90); do
  if curl -fsS http://127.0.0.1:8000/health >/dev/null 2>&1; then
    echo "[boot] Forkbase healthy"
    break
  fi
  sleep 1
done

export FORKBASE_SERVICE_KEY="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).service_role)' "$FB_DIR/.forkbase/api-keys.json")"
export SANDBOX_MCP_TOKEN="${SANDBOX_MCP_TOKEN:-sbx_$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')}"
export SANDBOX_ADMIN_TOKEN="${SANDBOX_ADMIN_TOKEN:-$SANDBOX_MCP_TOKEN}"

echo "[boot] starting 4 isolated MCP servers..."
./node_modules/.bin/tsx src/sandbox/server.ts &

for i in $(seq 1 40); do
  if curl -fsS http://127.0.0.1:4100/health >/dev/null 2>&1; then
    echo "[boot] Sandbox MCP healthy"
    break
  fi
  sleep 0.5
done

echo "[boot] running Forkbase setup (migrations, memory, 4 MCP servers, 13 pinned tools, Bouncer policy)..."
./node_modules/.bin/tsx src/forkbase/setup.ts

echo "[boot] starting NOUMS Kirana & Support app on 0.0.0.0:${PORT:-8080}..."
exec ./node_modules/.bin/tsx src/app/server.ts
