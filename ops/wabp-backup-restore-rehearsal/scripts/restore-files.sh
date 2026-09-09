#!/bin/sh
set -eu

backup_parent=${WABP_REHEARSAL_BACKUP_ROOT:-/rehearsal-output/extracted}
set -- "${backup_parent}"/backup-*
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  echo "restore-files: expected exactly one extracted backup root" >&2
  exit 1
fi
backup_root=$1

restore_tree() {
  source_path=$1
  target_path=$2
  test -d "${source_path}"
  mkdir -p "${target_path}"
  if [ -n "$(find "${target_path}" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    echo "restore-files: target is not empty: ${target_path}" >&2
    exit 1
  fi
  cp -a "${source_path}/." "${target_path}/"
  # `cp -a source/. target/` preserves children but does not portably apply the
  # source root's owner/mode to an already-created named-volume root. Normalize
  # that exact mount root after its contents are restored. These operations
  # intentionally leave the destination mount's SELinux label unchanged.
  chown --reference="${source_path}" -- "${target_path}"
  chmod --reference="${source_path}" -- "${target_path}"
  if [ "$(stat -c '%u:%g:%a' -- "${source_path}")" != "$(stat -c '%u:%g:%a' -- "${target_path}")" ]; then
    echo "restore-files: target root metadata differs after restore: ${target_path}" >&2
    exit 1
  fi
  if [ "${WABP_REHEARSAL_MODE:-fixture}" = production-archive ]; then
    # Archives do not define a portable UID authority. Normalize only these
    # disposable named-volume trees to the fixed application identity; -h and
    # the default -P recursion do not traverse restored symbolic links.
    chown -h -R -P 62003:62003 -- "${target_path}"
  fi
}

restore_tree "${backup_root}/paths/app/data/wwebjs_auth" /app/data/wwebjs_auth
restore_tree "${backup_root}/paths/app/data/baileys_auth" /app/data/baileys_auth
restore_tree "${backup_root}/paths/app/data/operator-console-whatsapp-web" /app/data/operator-console-whatsapp-web
restore_tree "${backup_root}/paths/app/data/media-storage" /app/data/media-storage
restore_tree "${backup_root}/paths/app/data/plugin-installations" /app/data/plugin-installations
restore_tree "${backup_root}/paths/runtime-bindings" /runtime-bindings
if [ -d "${backup_root}/databases/plugin-sqlite" ]; then
  restore_tree "${backup_root}/databases/plugin-sqlite" /app/data/plugin-databases
elif [ "${WABP_REHEARSAL_MODE:-fixture}" = production-archive ]; then
  # A pinned empty SQLite inventory may legitimately have no archive directory.
  test -z "$(find /app/data/plugin-databases -mindepth 1 -maxdepth 1 -print -quit)"
  chown 62003:62003 /app/data/plugin-databases
  chmod 0700 /app/data/plugin-databases
else
  echo 'restore-files: plugin SQLite authority is missing' >&2
  exit 1
fi

printf '%s\n' '{"filesystemRestored":true,"authorities":7}'
