#!/usr/bin/env bash
# Roll back to the image that was live before the last successful deploy.
set -euo pipefail
cd "$(dirname "$0")/.."
PREV=$(cat .previous_image 2>/dev/null || true)
[[ -n "$PREV" ]] || { echo "No previous image recorded."; exit 1; }
echo "==> Rolling back to $PREV"
exec ./scripts/deploy.sh "$PREV"
