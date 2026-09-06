#!/usr/bin/env bash
set -Eeuo pipefail

PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
unset BASH_ENV CDPATH DOCKER_CONTEXT DOCKER_HOST DOCKER_CONFIG COMPOSE_FILE COMPOSE_PROFILES

readonly config_file=/etc/topomare/wabp-console-lifecycle.env
[[ -f "$config_file" && ! -L "$config_file" ]] || {
  printf 'error: WABP console lifecycle configuration is unavailable\n' >&2
  exit 69
}
[[ "$(stat -c '%u:%g:%a' -- "$config_file")" == '0:0:600' ]] || {
  printf 'error: WABP console lifecycle configuration must be root-owned mode 0600\n' >&2
  exit 78
}
# shellcheck disable=SC1090
source "$config_file"
: "${WABP_CONSOLE_REPO_ROOT:?missing WABP_CONSOLE_REPO_ROOT}"
: "${WABP_CONSOLE_RELEASE_MANIFEST:?missing WABP_CONSOLE_RELEASE_MANIFEST}"
: "${WABP_CONSOLE_RELEASE_MANIFEST_SHA256:?missing WABP_CONSOLE_RELEASE_MANIFEST_SHA256}"
: "${WABP_CONSOLE_RELEASE_MODE:?missing WABP_CONSOLE_RELEASE_MODE}"
[[ "$WABP_CONSOLE_REPO_ROOT" == /* &&
  -d "$WABP_CONSOLE_REPO_ROOT" &&
  ! -L "$WABP_CONSOLE_REPO_ROOT" ]] || {
  printf 'error: WABP console repository root must be an absolute non-symlink directory\n' >&2
  exit 78
}
readonly canonical_repo_root="$(realpath -e -- "$WABP_CONSOLE_REPO_ROOT")"
[[ "$canonical_repo_root" == "$WABP_CONSOLE_REPO_ROOT" &&
  -f "$canonical_repo_root/ops/release/image_manifest.py" &&
  ! -L "$canonical_repo_root/ops/release/image_manifest.py" ]] || {
  printf 'error: WABP console repository root is not canonical or lacks the release controller\n' >&2
  exit 78
}
[[ "$WABP_CONSOLE_RELEASE_MANIFEST_SHA256" =~ ^sha256:[a-f0-9]{64}$ ]] || {
  printf 'error: invalid WABP console release digest\n' >&2
  exit 78
}
[[ "$WABP_CONSOLE_RELEASE_MODE" == production ]] || {
  printf 'error: WABP console lifecycle requires production mode\n' >&2
  exit 78
}
[[ "$WABP_CONSOLE_RELEASE_MANIFEST" == /protected/release-evidence/* ]] || {
  printf 'error: WABP console release manifest is outside the protected evidence root\n' >&2
  exit 78
}

# The root-owned host unit verifies a checkout owned by the deployment account.
# Scope Git's ownership exception to this one root-owned configured repository and this
# process tree; never mutate root's persistent Git configuration.
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=safe.directory
export GIT_CONFIG_VALUE_0="$WABP_CONSOLE_REPO_ROOT"

run_release() {
  python3 "$WABP_CONSOLE_REPO_ROOT/ops/release/image_manifest.py" console-run \
    --mode "$WABP_CONSOLE_RELEASE_MODE" \
    --manifest "$WABP_CONSOLE_RELEASE_MANIFEST" \
    --manifest-sha256 "$WABP_CONSOLE_RELEASE_MANIFEST_SHA256" \
    --repo-root "$WABP_CONSOLE_REPO_ROOT" \
    --action "$1"
}

case "${1:-}" in
  start)
    run_release start
    for _ in {1..60}; do
      if curl --silent --fail --max-time 2 --header 'Host: wabp.topomare.de' \
          http://127.0.0.1:3100/health >/dev/null; then
        exit 0
      fi
      sleep 1
    done
    printf 'error: WABP operator console did not become ready\n' >&2
    exit 1
    ;;
  stop)
    run_release stop
    ;;
  status)
    run_release status
    ;;
  *)
    printf 'usage: %s start|stop|status\n' "$0" >&2
    exit 64
    ;;
esac
