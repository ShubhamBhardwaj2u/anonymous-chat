#!/usr/bin/env bash
# Starts Redis and the app in the background for a test Codespace.
# A fresh admin token is made for each Codespace and saved in .devcontainer/admin-token.txt (not committed).
set -euo pipefail
cd "$(dirname "$0")/.."
redis-server --daemonize yes --save '' --appendonly no >/dev/null
token_file=.devcontainer/admin-token.txt
[ -s "$token_file" ] || openssl rand -hex 24 > "$token_file"
export ADMIN_TOKEN
ADMIN_TOKEN="$(cat "$token_file")"
cd app
[ -d dist ] || npm run build
pkill -f "node dist/index.js" 2>/dev/null || true
nohup node dist/index.js > /tmp/app.log 2>&1 &
echo "App starting on port 3000. Admin token: $ADMIN_TOKEN (also in $token_file). Log: /tmp/app.log"
