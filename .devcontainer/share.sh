#!/usr/bin/env bash
# Share the test app with other people (anyone with the link), or make it private again.
#   bash .devcontainer/share.sh          -> public, prints the link to share
#   bash .devcontainer/share.sh private  -> only you (signed in to GitHub)
set -euo pipefail
if [ -z "${CODESPACE_NAME:-}" ]; then echo "Run this inside a GitHub Codespace." >&2; exit 1; fi
mode="${1:-public}"
case "$mode" in public|private) ;; *) echo "usage: $0 [public|private]" >&2; exit 2 ;; esac
gh codespace ports visibility "3000:$mode" -c "$CODESPACE_NAME" >/dev/null
url="https://${CODESPACE_NAME}-3000.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
if [ "$mode" = public ]; then
  echo "Public. Share this link: $url"
  echo "Anyone with it can chat. Run 'bash .devcontainer/share.sh private' when you're done."
else
  echo "Private again. Only you can open $url"
fi
