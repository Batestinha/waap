#!/usr/bin/env bash
set -Eeuo pipefail

PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH PYTHONDONTWRITEBYTECODE=1
unset BASH_ENV CDPATH COMPOSE_FILE COMPOSE_PROFILES DOCKER_CONFIG DOCKER_CONTEXT DOCKER_HOST

die() {
  printf 'wabp coordinated backup: %s\n' "$*" >&2
  exit 1
}

[[ $# == 1 && "$1" =~ ^[a-z0-9][a-z0-9._-]{2,127}$ ]] \
  || die 'one safe lowercase capture reason is required'
[[ $(id -u) -eq 0 ]] || die 'root is required'
reason=$1
release_root=/opt/topomare/wabp/current
credential_root=${CREDENTIALS_DIRECTORY:-}
[[ "$credential_root" == /* && -d "$credential_root" && ! -L "$credential_root" ]] \
  || die 'systemd credential directory is required'

read_credential() {
  local file=$1 value
  [[ -f "$credential_root/$file" && ! -L "$credential_root/$file" ]] \
    || die "missing systemd credential $file"
  IFS= read -r value < "$credential_root/$file" || true
  [[ "$value" =~ ^sha256:[a-f0-9]{64}$ ]] || die "credential $file is not an exact digest"
  printf '%s' "$value"
}

manifest_digest=$(read_credential manifest-digest)
release_digest=$(read_credential release-digest)

exec /usr/bin/python3 "$release_root/ops/release/image_manifest.py" coordinated-backup \
  --mode production \
  --manifest /etc/topomare/wabp/release-manifest.json \
  --manifest-sha256 "$manifest_digest" \
  --coordinated-release-digest "$release_digest" \
  --repo-root "$release_root" \
  --security-overlay /etc/topomare/wabp/compose.security.yaml \
  --env-root /etc/topomare/wabp/runtime-bindings \
  --receipt-root /var/lib/topomare/recovery-receipts/wabp \
  --reason "$reason"
