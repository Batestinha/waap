#!/bin/sh
set -eu

backup_parent=${WABP_REHEARSAL_BACKUP_ROOT:-/rehearsal-output/extracted}
set -- "${backup_parent}"/backup-*
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  echo "restore-postgres: expected exactly one extracted backup root" >&2
  exit 1
fi
backup_root=$1
platform_dump=${backup_root}/databases/postgres/platform.pgdump
whatsmeow_dump=${backup_root}/databases/postgres/whatsmeow.pgdump
test -s "${platform_dump}"
test -s "${whatsmeow_dump}"

database_url=${DATABASE_URL%\?schema=public}
non_system_tables=$(psql --no-psqlrc --tuples-only --no-align --set=ON_ERROR_STOP=1 \
  --dbname "${database_url}" \
  --command "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')")
if [ "${non_system_tables}" != "0" ]; then
  echo "restore-postgres: target database is not empty" >&2
  exit 1
fi

for dump in "${platform_dump}" "${whatsmeow_dump}"; do
  # PostgreSQL errors may include a failing row's private data. Do not emit them
  # into terminal/CI evidence; exact inventories provide the independent gate.
  if ! pg_restore --exit-on-error --clean --if-exists --no-owner --no-privileges \
    --dbname "${database_url}" "${dump}" >/dev/null 2>&1; then
    echo 'restore-postgres: isolated dump restore failed (private SQL diagnostics suppressed)' >&2
    exit 1
  fi
done

printf '%s\n' '{"postgresRestored":true,"authorities":["platform","whatsmeow"]}'
