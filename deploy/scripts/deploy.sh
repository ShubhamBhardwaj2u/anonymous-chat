#!/usr/bin/env bash
# Deploy a specific image to this server, verify it, and roll back automatically on failure.
#   ./scripts/deploy.sh ghcr.io/<owner>/anonymous-chat:<git-sha>
set -euo pipefail
cd "$(dirname "$0")/.."

NEW_IMAGE="${1:?usage: deploy.sh <image>}"
[[ -f .env ]] || { echo "missing .env (copy .env.example)"; exit 1; }
DOMAIN=$(grep -E '^DOMAIN=' .env | cut -d= -f2-)
PREV_IMAGE=$(grep -E '^APP_IMAGE=' .env | cut -d= -f2- || true)

set_image() { sed -i "s|^APP_IMAGE=.*|APP_IMAGE=$1|" .env; }

echo "==> Deploying ${NEW_IMAGE} (previous: ${PREV_IMAGE:-none})"
set_image "$NEW_IMAGE"
docker compose pull --quiet app
docker compose up -d --remove-orphans

check() {
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 3 "https://${DOMAIN}/readyz" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

if check; then
  echo "${PREV_IMAGE}" > .previous_image
  docker image prune -f >/dev/null
  echo "==> Deploy OK: https://${DOMAIN}"
else
  echo "!!  Health check failed, rolling back to ${PREV_IMAGE}"
  docker compose logs --tail 50 app || true
  set_image "$PREV_IMAGE"
  docker compose up -d --remove-orphans
  exit 1
fi
