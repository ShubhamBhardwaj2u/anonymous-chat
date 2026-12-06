#!/usr/bin/env bash
# Restore Redis from a backup file:  ./scripts/restore.sh backups/redis-XXXX.rdb.gz
# Stops the app briefly. Active chats are lost (they are ephemeral anyway).
set -euo pipefail
cd "$(dirname "$0")/.."
FILE="${1:?usage: restore.sh <backup.rdb.gz>}"
read -r -p "Restore ${FILE}? This replaces all current Redis data. [y/N] " ok
[[ "$ok" == "y" ]] || exit 1
docker compose stop app redis
gunzip -c "$FILE" > /tmp/dump.rdb
# Redis prefers the AOF over dump.rdb on startup, so: load the snapshot with AOF off,
# then switch AOF on, which rewrites the AOF from the restored data.
docker compose run --rm --no-deps -T -v /tmp/dump.rdb:/restore/dump.rdb --entrypoint sh redis -c '
  set -e
  unset REDISCLI_AUTH
  rm -rf /data/appendonlydir
  cp /restore/dump.rdb /data/dump.rdb
  redis-server --dir /data --appendonly no --daemonize yes
  until redis-cli ping 2>/dev/null | grep -q PONG; do sleep 0.2; done
  redis-cli CONFIG SET appendonly yes >/dev/null
  sleep 1
  until redis-cli INFO persistence | grep -q "aof_rewrite_in_progress:0"; do sleep 0.2; done
  until redis-cli INFO persistence | grep -q "aof_rewrite_scheduled:0"; do sleep 0.2; done
  echo "keys restored: $(redis-cli DBSIZE)"
  redis-cli SHUTDOWN SAVE >/dev/null 2>&1 || true
'
rm /tmp/dump.rdb
docker compose up -d
echo "restored from ${FILE}"
