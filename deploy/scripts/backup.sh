#!/usr/bin/env bash
# Snapshot Redis (bans, reports, stats) to ./backups, keep 14 days, and
# optionally copy off-site with rclone (set RCLONE_REMOTE in .env, e.g. "azblob:anonchat-backups").
# Installed as a daily cron job by cloud-init.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

before=$(docker compose exec -T redis redis-cli LASTSAVE)
docker compose exec -T redis redis-cli BGSAVE >/dev/null
for _ in $(seq 1 60); do
  [[ "$(docker compose exec -T redis redis-cli LASTSAVE)" != "$before" ]] && break
  sleep 1
done

docker compose cp redis:/data/dump.rdb "backups/redis-${STAMP}.rdb"
gzip -9 "backups/redis-${STAMP}.rdb"
find backups -name 'redis-*.rdb.gz' -mtime +14 -delete
echo "backup ok: backups/redis-${STAMP}.rdb.gz ($(du -h "backups/redis-${STAMP}.rdb.gz" | cut -f1))"

REMOTE=$(grep -E '^RCLONE_REMOTE=' .env | cut -d= -f2- || true)
if [[ -n "${REMOTE}" ]] && command -v rclone >/dev/null; then
  rclone copy "backups/redis-${STAMP}.rdb.gz" "${REMOTE}" && echo "uploaded to ${REMOTE}"
fi
