#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd -- "${SCRIPT_DIR}/../.." && pwd)
REHEARSAL_COMPOSE_FILE=${SCRIPT_DIR}/compose.yaml
RUN_ROOT=${REPO_ROOT}/tmp/wabp-backup-restore-rehearsal
REPORT_DIR=${WABP_REHEARSAL_REPORT_DIR:-${REPO_ROOT}/tmp/wabp-backup-restore-rehearsal-reports}
RUN_STAMP=$(date -u +%Y%m%d%H%M%S)
RUN_NONCE=$(printf '%04x' "${RANDOM}")
PROJECT=${WABP_REHEARSAL_PROJECT_NAME:-wabp-restore-rehearsal-${RUN_STAMP}-${RUN_NONCE}}
WABP_REHEARSAL_MODE=fixture
if (( $# > 0 )); then
  if (( $# != 6 )) || [[ $1 != --production-archive || $3 != --expectations || $5 != --expectations-sha256 ]]; then
    echo 'Usage: run.sh [--production-archive FILE --expectations FILE --expectations-sha256 HEX]' >&2
    exit 64
  fi
  WABP_REHEARSAL_MODE=production-archive
  PRODUCTION_ARCHIVE=$2
  PRODUCTION_EXPECTATIONS=$4
  PRODUCTION_EXPECTATIONS_SHA256=$6
  # Production material must never be forwarded to a remote Docker context.
  unset DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROFILES
  export DOCKER_HOST=unix:///var/run/docker.sock
  [[ -S /var/run/docker.sock ]] || { echo 'Production rehearsal requires a local disposable Docker host.' >&2; exit 1; }
  command -v python3 >/dev/null || { echo 'Production archive preflight requires Python 3.' >&2; exit 1; }
fi
export WABP_REHEARSAL_MODE
export WABP_REHEARSAL_CUTOVER_ID=${PROJECT}

if [[ ! ${PROJECT} =~ ^wabp-restore-rehearsal-[0-9]{14}-[0-9a-f]{4}$ ]]; then
  echo "Refusing unsafe rehearsal project name: ${PROJECT}" >&2
  exit 1
fi
for command in docker git id node sha256sum stat tar; do
  command -v "${command}" >/dev/null || { echo "Missing required command: ${command}" >&2; exit 1; }
done
if [[ -n $(git -C "${REPO_ROOT}" status --porcelain --untracked-files=normal) ]]; then
  echo "The WABP rehearsal requires a clean Git worktree so image evidence maps to one commit." >&2
  exit 1
fi

umask 077
mkdir -p "${RUN_ROOT}" "${REPORT_DIR}"
TEST_ROOT=$(mktemp -d "${RUN_ROOT}/${PROJECT}.XXXXXX")
ARTIFACT_DIR=${TEST_ROOT}/artifacts
mkdir -m 0700 "${ARTIFACT_DIR}"
WABP_REHEARSAL_HOST_UID=$(id -u)
WABP_REHEARSAL_HOST_GID=$(id -g)
if [[ ! ${WABP_REHEARSAL_HOST_UID} =~ ^(0|[1-9][0-9]*)$ \
  || ! ${WABP_REHEARSAL_HOST_GID} =~ ^(0|[1-9][0-9]*)$ \
  || ${WABP_REHEARSAL_HOST_UID} -gt 4294967294 \
  || ${WABP_REHEARSAL_HOST_GID} -gt 4294967294 \
  || $(stat -c '%u' "${ARTIFACT_DIR}") != "${WABP_REHEARSAL_HOST_UID}" \
  || $(stat -c '%g' "${ARTIFACT_DIR}") != "${WABP_REHEARSAL_HOST_GID}" \
  || $(stat -c '%a' "${ARTIFACT_DIR}") != 700 ]]; then
  echo "Refusing an invalid rehearsal artifact-root ownership boundary." >&2
  exit 1
fi

export COMPOSE_PROJECT_NAME=${PROJECT}
export WABP_REHEARSAL_APP_IMAGE=${PROJECT}-app:local
export WABP_REHEARSAL_ARTIFACT_DIR=${ARTIFACT_DIR}
export WABP_REHEARSAL_GIT_COMMIT
export WABP_REHEARSAL_HOST_UID
export WABP_REHEARSAL_HOST_GID
WABP_REHEARSAL_GIT_COMMIT=$(git -C "${REPO_ROOT}" rev-parse HEAD)

PROJECT_CLEANED=0
CLEANUP_ARMED=0

compose() {
  docker compose --env-file /dev/null --file "${REHEARSAL_COMPOSE_FILE}" --project-name "${PROJECT}" "$@"
}

assert_project_resources_absent() {
  local containers volumes networks
  containers=$(docker ps --all --quiet --filter "label=com.docker.compose.project=${PROJECT}") || return 1
  volumes=$(docker volume ls --quiet --filter "label=com.docker.compose.project=${PROJECT}") || return 1
  networks=$(docker network ls --quiet --filter "label=com.docker.compose.project=${PROJECT}") || return 1
  if [[ -n ${containers}${volumes}${networks} ]]; then
    echo "Project-scoped rehearsal resources remain after cleanup." >&2
    return 1
  fi
}

remove_remaining_project_volumes() {
  local volume_name compose_project rehearsal_project rehearsal_kind
  local -a volume_names=()
  mapfile -t volume_names < <(
    docker volume ls --quiet --filter "label=com.docker.compose.project=${PROJECT}"
  )
  for volume_name in "${volume_names[@]}"; do
    compose_project=$(docker volume inspect --format '{{ index .Labels "com.docker.compose.project" }}' "${volume_name}")
    rehearsal_project=$(docker volume inspect --format '{{ index .Labels "com.topomare.rehearsal.project" }}' "${volume_name}")
    rehearsal_kind=$(docker volume inspect --format '{{ index .Labels "com.topomare.rehearsal.kind" }}' "${volume_name}")
    if [[ ${volume_name} != "${PROJECT}_"* \
      || ${compose_project} != "${PROJECT}" \
      || ${rehearsal_project} != "${PROJECT}" \
      || ${rehearsal_kind} != wabp-backup-restore-v1 ]]; then
      echo "Refusing to remove a volume outside the exact rehearsal project labels: ${volume_name}" >&2
      return 1
    fi
  done
  if (( ${#volume_names[@]} > 0 )); then
    docker volume rm -- "${volume_names[@]}" >/dev/null
  fi
}

destroy_project_state() {
  local cleanup_status=0
  assert_project_resource_labels || return 1
  compose down --volumes --remove-orphans --timeout 20 || cleanup_status=1
  remove_remaining_project_volumes || cleanup_status=1
  assert_project_resources_absent || cleanup_status=1
  return "${cleanup_status}"
}

# Refuse the entire destructive phase if even one matching object lacks both
# independent ownership labels. This includes one-off/orphan containers.
assert_project_resource_labels() {
  local kind object labels ids
  for kind in container volume network; do
    case ${kind} in
      container) ids=$(docker ps --all --quiet --filter "label=com.docker.compose.project=${PROJECT}") || return 1 ;;
      volume) ids=$(docker volume ls --quiet --filter "label=com.docker.compose.project=${PROJECT}") || return 1 ;;
      network) ids=$(docker network ls --quiet --filter "label=com.docker.compose.project=${PROJECT}") || return 1 ;;
    esac
    while IFS= read -r object; do
      [[ -n ${object} ]] || continue
      if [[ ${kind} == container ]]; then
        labels=$(docker container inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}|{{ index .Config.Labels "com.topomare.rehearsal.project" }}|{{ index .Config.Labels "com.topomare.rehearsal.kind" }}|{{ index .Config.Labels "de.topomare.rehearsal.cutover" }}' "${object}") || return 1
      else
        labels=$(docker "${kind}" inspect --format '{{ index .Labels "com.docker.compose.project" }}|{{ index .Labels "com.topomare.rehearsal.project" }}|{{ index .Labels "com.topomare.rehearsal.kind" }}|{{ index .Labels "de.topomare.rehearsal.cutover" }}' "${object}") || return 1
      fi
      [[ ${labels} == "${PROJECT}|${PROJECT}|wabp-backup-restore-v1|${WABP_REHEARSAL_CUTOVER_ID}" ]] || {
        echo 'Refusing cleanup: resource ownership labels differ.' >&2; return 1;
      }
    done <<< "${ids}"
  done
}

cleanup_project() {
  local cleanup_status=0
  if (( PROJECT_CLEANED == 1 )); then
    return 0
  fi
  destroy_project_state || cleanup_status=1
  if docker image inspect "${WABP_REHEARSAL_APP_IMAGE}" >/dev/null 2>&1; then
    local image_project
    image_project=$(docker image inspect --format '{{ index .Config.Labels "com.topomare.rehearsal.project" }}|{{ index .Config.Labels "com.topomare.rehearsal.kind" }}|{{ index .Config.Labels "de.topomare.rehearsal.cutover" }}' "${WABP_REHEARSAL_APP_IMAGE}")
    if [[ ${image_project} != "${PROJECT}|wabp-backup-restore-v1|${WABP_REHEARSAL_CUTOVER_ID}" ]]; then
      echo "Refusing to remove an image without the exact rehearsal project label." >&2
      cleanup_status=1
    elif ! docker image rm "${WABP_REHEARSAL_APP_IMAGE}" >/dev/null; then
      cleanup_status=1
    fi
  fi
  if (( cleanup_status == 0 )); then
    PROJECT_CLEANED=1
  fi
  return "${cleanup_status}"
}

remove_test_root() {
  case ${TEST_ROOT} in
    "${RUN_ROOT}"/${PROJECT}.*)
      [[ -d ${TEST_ROOT} && ! -L ${TEST_ROOT} ]] || return 1
      # Verified source modes may legitimately be 0500. Make only generated
      # copied directories removable, without following restored symlinks.
      find -P "${TEST_ROOT}" -type d -exec chmod u+rwx -- {} +
      rm -rf -- "${TEST_ROOT}"
      ;;
    *) echo "Refusing unsafe temporary directory cleanup: ${TEST_ROOT}" >&2; return 1 ;;
  esac
}

on_exit() {
  local status=$?
  trap - EXIT
  if (( CLEANUP_ARMED == 1 )); then
    cleanup_project || status=1
  fi
  if (( status != 0 )) && [[ ${WABP_REHEARSAL_RETAIN_FAILURE_ARTIFACTS:-0} == 1 ]]; then
    chmod -R go-rwx "${TEST_ROOT}" 2>/dev/null || true
    echo "Rehearsal failed; protected secret-equivalent artifacts retained at ${TEST_ROOT}" >&2
  else
    remove_test_root || status=1
  fi
  exit "${status}"
}
trap on_exit EXIT

if [[ ${WABP_REHEARSAL_MODE} == production-archive ]]; then
  # Detached pins, safe extraction, and every manifest byte/mode are checked
  # before CLEANUP_ARMED or any Docker resource creation. Only private COPIES
  # enter the disposable bind mount, never the supplied archive's parent path.
  WABP_REHEARSAL_CUTOVER_ID=$(node "${SCRIPT_DIR}/scripts/stage-production-archive.mjs" \
    "${PRODUCTION_ARCHIVE}" "${PRODUCTION_EXPECTATIONS}" "${PRODUCTION_EXPECTATIONS_SHA256}" "${ARTIFACT_DIR}")
fi

if [[ ${WABP_REHEARSAL_MODE} == fixture ]]; then
  # The Gallery ships independently. Stage only the exact pinned SQL, never
  # the checkout's working files, and never include it in the runtime image.
  gallery=${REPO_ROOT}/.cache/official-plugin-tests/piwigo-gallery
  pin=$(node -p "require(process.argv[1]).plugins.find(p => p.pluginId === 'official.piwigo-gallery').commit" \
    "${REPO_ROOT}/tests/fixtures/official-plugins.lock.json")
  if [[ ! ${pin} =~ ^[a-f0-9]{40}$ ]] || ! git -C "${gallery}" cat-file -e "${pin}^{commit}" 2>/dev/null; then
    echo "Missing pinned Gallery fixture. Run npm run test:fixtures first." >&2
    exit 1
  fi
  git -C "${gallery}" archive --prefix=gallery/ "${pin}" migrations/gallery | tar -C "${ARTIFACT_DIR}" -xf -
fi

assert_project_resources_absent
if docker image inspect "${WABP_REHEARSAL_APP_IMAGE}" >/dev/null 2>&1; then
  echo "Refusing to reuse an existing rehearsal application image." >&2
  exit 1
fi
CLEANUP_ARMED=1

echo "[1/9] Resolve exact configuration and build the isolated application image"
compose config > "${ARTIFACT_DIR}/resolved-compose.yaml"
WABP_REHEARSAL_COMPOSE_CONFIG_SHA256=$(sha256sum "${ARTIFACT_DIR}/resolved-compose.yaml" | awk '{print $1}')
export WABP_REHEARSAL_COMPOSE_CONFIG_SHA256
compose --profile rehearsal pull postgres redis
compose --profile rehearsal build fixture-writer
node "${SCRIPT_DIR}/scripts/image-inventory.mjs" \
  app "${WABP_REHEARSAL_APP_IMAGE}" \
  postgres docker.io/library/postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685 \
  redis docker.io/library/redis@sha256:e7723ff73d963f5cc6d9c4643ea3d989527a402a319239054e9472a7fb9219a2 \
  > "${ARTIFACT_DIR}/image-inventory.json"

if [[ ${WABP_REHEARSAL_MODE} == fixture ]]; then
echo "[2/9] Create source state with current migrations and every WABP authority"
compose up --detach --wait --wait-timeout 60 postgres redis
compose --profile rehearsal run --rm migrate
compose --profile rehearsal run --rm fixture-writer

echo "[3/9] Quiesce and prove the application writer set is empty"
running_services=$(compose ps --services --status running | sort)
if [[ ${running_services} != $'postgres\nredis' ]]; then
  echo "Unexpected running service during capture epoch:" >&2
  printf '%s\n' "${running_services}" >&2
  exit 1
fi

echo "[4/9] Create and independently verify the coordinated backup"
compose --profile rehearsal run --rm backup > "${ARTIFACT_DIR}/backup-command.json"
mapfile -t archives < <(find "${ARTIFACT_DIR}" -maxdepth 1 -type f -name 'backup-*.tar.gz' -print)
if (( ${#archives[@]} != 1 )); then
  echo "Expected exactly one rehearsal backup archive." >&2
  exit 1
fi
mkdir -m 0700 "${ARTIFACT_DIR}/extracted"
node "${SCRIPT_DIR}/scripts/verify-backup.mjs" \
  "${archives[0]}" \
  "${ARTIFACT_DIR}/extracted" \
  "${ARTIFACT_DIR}/source-expectations.json"

echo "[5/9] Destroy only the labeled disposable source state"
destroy_project_state
else
  echo '[2-5/9] Offline production archive: no source capture, seeding, or source-state destruction'
fi

echo "[6/9] Recreate and prove empty restore targets"
compose up --detach --wait --wait-timeout 60 postgres redis
non_system_tables=$(compose exec -T postgres psql --no-psqlrc --tuples-only --no-align \
  --username wa_bot --dbname wa_bot \
  --command "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')")
redis_keys=$(compose exec -T redis redis-cli --raw DBSIZE)
if [[ ${non_system_tables} != 0 || ${redis_keys} != 0 ]]; then
  echo "A recreated restore target was not empty." >&2
  exit 1
fi
for database in {0..15}; do
  [[ $(compose exec -T redis redis-cli --raw -n "${database}" DBSIZE) == 0 ]] || {
    echo 'A Redis restore database was not empty.' >&2; exit 1;
  }
done

echo "[7/9] Restore PostgreSQL, filesystem/auth state, Gallery SQLite, and Redis"
compose --profile rehearsal run --rm restore-postgres
compose --profile rehearsal run --rm --no-deps restore-files
compose stop --timeout 20 redis
compose --profile rehearsal run --rm --no-deps restore-redis
compose up --detach --wait --wait-timeout 60 redis
if [[ ${WABP_REHEARSAL_MODE} == fixture ]]; then
  compose --profile rehearsal run --rm migrate
fi

echo "[8/9] Validate migrations, identity, callback/idempotency, and storage integrity"
if [[ ${WABP_REHEARSAL_MODE} == production-archive ]]; then
  compose --profile rehearsal run --rm verifier node /rehearsal/verify-production.mjs
else
  compose --profile rehearsal run --rm verifier
fi
running_services=$(compose ps --services --status running | sort)
if [[ ${running_services} != $'postgres\nredis' ]]; then
  echo "Unexpected running service after restore verification." >&2
  exit 1
fi

echo "[9/9] Remove exact labeled resources and write the sanitized report"
cleanup_project
REPORT_PATH=${REPORT_DIR}/${PROJECT}.json
node "${SCRIPT_DIR}/scripts/make-report.mjs" \
  "${ARTIFACT_DIR}/artifact-verification.json" \
  "${ARTIFACT_DIR}/restore-verification.json" \
  "${ARTIFACT_DIR}/image-inventory.json" \
  "${REPORT_PATH}"
remove_test_root
trap - EXIT
printf 'WABP backup/restore rehearsal PASS: %s\n' "${REPORT_PATH}"
