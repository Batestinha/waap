#!/usr/bin/env bash
set -euo pipefail
mode=$1
role=$2
revision=$3
[[ $revision =~ ^[0-9a-f]{40}$ && $role =~ ^(application|console)$ ]]
[[ $mode == check || $mode == publish ]]
sudo -n python3 - <<'PY'
from datetime import datetime, timezone
from pathlib import Path
import json, sys
def state(path):
    d=json.loads(Path(path).read_bytes())
    age=(datetime.now(timezone.utc)-datetime.fromisoformat(d["observedAt"].replace("Z","+00:00"))).total_seconds()
    if not 0 <= age <= 120: sys.exit(75)
    return d
p=state("/run/topomare/pressure-state.json")
t=state("/run/topomare/workload-summary/background-throttle.json")
if p["ioFullAvg10"]>=5 or p["consecutiveIoSamples"] or p["emergencyMode"] or t["starving"] or t["throttled"]:
    sys.exit(75)
PY
growth=8
arguments=()
if [[ -f ops/dependencies/runtime-release.json ]] && grep -q '^FROM .* AS wabp-[0-9a-f]\{12\}-app$' Transport.Dockerfile; then
    growth=16
fi
if [[ -f base-$role ]]; then
    if [[ ! -f native-overlay ]]; then growth=1; fi
    base=$(cat "base-$role")
    [[ $base =~ ^[[:alnum:].:/_-]+@sha256:[a-f0-9]{64}$ ]]
    arguments+=(--build-arg "BASE_IMAGE=$base")
fi
if [[ -f base-$role || -f ops/dependencies/runtime-release.json ]]; then
    arguments+=(--label "de.topomare.wabp.role=$role")
fi
output=(--output type=cacheonly --metadata-file "$PWD/check-$role.json")
if [[ $mode == publish ]]; then
    output=(--tag "169.254.74.1:5055/topomare/wabp-transport-updates:$role-$revision" --push --provenance=false --metadata-file "$PWD/image-$role.json")
fi
sudo -n timeout 2700 /usr/local/libexec/topomare-guarded-build run --profile /etc/topomare/host-profile.json \
    --expected-growth-gib "$growth" --label "WABP transport qualification $role ${revision:0:12}" -- \
    docker buildx build --builder topomare-guarded --platform linux/amd64 --progress=plain \
    --label "org.opencontainers.image.revision=$revision" --label "org.topomare.source.tree=$(cat source-tree)" \
    --label "de.topomare.source.tree=$(cat source-tree)" \
    "${arguments[@]}" "${output[@]}" -f Transport.Dockerfile .
