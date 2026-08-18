#!/bin/sh
set -eu

backup_parent=${WABP_REHEARSAL_BACKUP_ROOT:-/rehearsal-output/extracted}
set -- "${backup_parent}"/backup-*
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  echo "restore-redis: expected exactly one extracted backup root" >&2
  exit 1
fi
source_dump=$1/databases/redis/dump.rdb
test -s "${source_dump}"

if [ -n "$(find /data -mindepth 1 -maxdepth 1 -print -quit)" ]; then
  echo "restore-redis: target volume is not empty" >&2
  exit 1
fi
cp "${source_dump}" /data/dump.rdb
chown redis:redis /data/dump.rdb
chmod 0600 /data/dump.rdb

printf '%s\n' '{"redisRestored":true}'
