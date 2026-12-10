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

# Make the link public by itself, so it can be shared from a phone without typing anything.
# The port only exists once the editor has connected, so keep trying for up to 5 minutes.
# To lock it again: Ports tab -> port 3000 -> Port visibility -> Private (or: bash .devcontainer/share.sh private).
if [ -n "${CODESPACE_NAME:-}" ] && [ "${SHARE_PUBLIC:-true}" = true ]; then
  cd ..
  nohup bash -c '
    for i in $(seq 1 30); do
      if curl -fs http://127.0.0.1:3000/healthz >/dev/null && bash .devcontainer/share.sh public; then exit 0; fi
      sleep 10
    done
    echo "Could not make port 3000 public; use the Ports tab instead."
  ' > /tmp/share.log 2>&1 &
  echo "Making the link public in the background (see /tmp/share.log)."
fi
