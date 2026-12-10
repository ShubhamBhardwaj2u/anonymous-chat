#!/usr/bin/env bash
# Starts Redis and the app in the background for a test Codespace, then makes the link public.
# Safe to run again: it only starts what isn't already running. Runs when the Codespace starts
# and each time the editor (re)connects.
# A fresh admin token is made for each Codespace and saved in .devcontainer/admin-token.txt (not committed).
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
healthy() { curl -fs --max-time 2 http://127.0.0.1:3000/healthz >/dev/null; }

redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes --save '' --appendonly no >/dev/null
token_file=.devcontainer/admin-token.txt
[ -s "$token_file" ] || openssl rand -hex 24 > "$token_file"

if healthy; then
  echo "App already running on port 3000."
else
  # Always rebuild: after syncing new code, the old build must not keep running.
  (cd app && npm run build >/tmp/build.log 2>&1) || { echo "Build failed; see /tmp/build.log" >&2; tail -20 /tmp/build.log >&2; }
  # setsid -f: start in its own session, so Codespaces doesn't stop it when this script ends.
  (cd app && ADMIN_TOKEN="$(cat "$root/$token_file")" setsid -f node dist/index.js > /tmp/app.log 2>&1 < /dev/null)
  for _ in $(seq 1 30); do healthy && break; sleep 1; done
  if healthy; then echo "App started on port 3000. Log: /tmp/app.log"; else echo "App did not start; see /tmp/app.log" >&2; tail -20 /tmp/app.log >&2 || true; fi
fi
echo "Admin token: $(cat "$token_file") (also in $token_file)"

# Make the link public by itself, so it can be shared from a phone without typing anything.
# The port only exists once the editor has connected, so keep trying for up to 5 minutes.
# To lock it again: Ports tab -> port 3000 -> Port visibility -> Private (or: bash .devcontainer/share.sh private).
if [ -n "${CODESPACE_NAME:-}" ] && [ "${SHARE_PUBLIC:-true}" = true ]; then
  setsid -f bash -c '
    for i in $(seq 1 30); do
      if curl -fs --max-time 2 http://127.0.0.1:3000/healthz >/dev/null && bash .devcontainer/share.sh public; then exit 0; fi
      sleep 10
    done
    echo "Could not make port 3000 public; use the Ports tab instead."
  ' > /tmp/share.log 2>&1 < /dev/null
  echo "Making the link public in the background (see /tmp/share.log)."
fi
