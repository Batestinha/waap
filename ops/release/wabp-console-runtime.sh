#!/usr/bin/env bash
set -Eeuo pipefail

PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
unset BASH_ENV CDPATH DOCKER_CONTEXT DOCKER_HOST DOCKER_CONFIG COMPOSE_FILE COMPOSE_PROFILES

readonly config_file=/etc/topomare/wabp/console-lifecycle.env
readonly release_tool=/usr/local/libexec/topomare/wabp-image-manifest
[[ -f "$config_file" && ! -L "$config_file" ]] || {
  printf 'error: WABP console lifecycle configuration is unavailable\n' >&2
  exit 69
}
[[ "$(stat -c '%u:%g:%a' -- "$config_file")" == '0:0:600' ]] || {
  printf 'error: WABP console lifecycle configuration must be root-owned mode 0600\n' >&2
  exit 78
}
[[ -f "$release_tool" && ! -L "$release_tool" ]] || {
  printf 'error: WABP release lifecycle tool is unavailable\n' >&2
  exit 69
}
[[ "$(stat -c '%u:%g:%a' -- "$release_tool")" == '0:0:755' ]] || {
  printf 'error: WABP release lifecycle tool must be root-owned mode 0755\n' >&2
  exit 78
}
# shellcheck disable=SC1090
source "$config_file"
: "${WABP_CONSOLE_REPO_ROOT:?missing WABP_CONSOLE_REPO_ROOT}"
: "${WABP_CONSOLE_RELEASE_MANIFEST:?missing WABP_CONSOLE_RELEASE_MANIFEST}"
: "${WABP_CONSOLE_RELEASE_MANIFEST_SHA256:?missing WABP_CONSOLE_RELEASE_MANIFEST_SHA256}"
: "${WABP_CONSOLE_RELEASE_MODE:?missing WABP_CONSOLE_RELEASE_MODE}"
: "${WABP_COORDINATED_RELEASE_DIGEST:?missing WABP_COORDINATED_RELEASE_DIGEST}"
[[ "$WABP_CONSOLE_REPO_ROOT" == /opt/topomare/wabp/current ]] || {
  printf 'error: unexpected WABP console repository root\n' >&2
  exit 78
}
[[ "$WABP_CONSOLE_RELEASE_MANIFEST_SHA256" =~ ^sha256:[a-f0-9]{64}$ ]] || {
  printf 'error: invalid WABP console release digest\n' >&2
  exit 78
}
[[ "$WABP_COORDINATED_RELEASE_DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]] || {
  printf 'error: invalid coordinated release digest\n' >&2
  exit 78
}
[[ "$WABP_CONSOLE_RELEASE_MODE" == production ]] || {
  printf 'error: WABP console lifecycle requires production mode\n' >&2
  exit 78
}
[[ "$WABP_CONSOLE_RELEASE_MANIFEST" == /etc/topomare/wabp/release-manifest.json ]] || {
  printf 'error: WABP console release manifest is not canonical\n' >&2
  exit 78
}
readonly security_overlay=/etc/topomare/wabp/compose.security.yaml
[[ -f "$security_overlay" && ! -L "$security_overlay" ]] || {
  printf 'error: WABP security overlay is unavailable\n' >&2
  exit 69
}
[[ "$(stat -c '%u:%g:%a' -- "$security_overlay")" == '0:0:644' ]] || {
  printf 'error: WABP security overlay must be root-owned mode 0644\n' >&2
  exit 78
}

# The root-owned host unit verifies a checkout owned by the deployment account.
# Scope Git's ownership exception to this one hard-coded repository and this
# process tree; never mutate root's persistent Git configuration.
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=safe.directory
export GIT_CONFIG_VALUE_0="$WABP_CONSOLE_REPO_ROOT"

run_release() {
  python3 "$release_tool" console-run \
    --mode "$WABP_CONSOLE_RELEASE_MODE" \
    --manifest "$WABP_CONSOLE_RELEASE_MANIFEST" \
    --manifest-sha256 "$WABP_CONSOLE_RELEASE_MANIFEST_SHA256" \
    --coordinated-release-digest "$WABP_COORDINATED_RELEASE_DIGEST" \
    --repo-root "$WABP_CONSOLE_REPO_ROOT" \
    --security-overlay "$security_overlay" \
    --action "$1"
}

case "${1:-}" in
  start)
    run_release start
    for _ in {1..60}; do
      if curl --silent --fail --max-time 2 --header 'Host: waap.topomare.de' \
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
