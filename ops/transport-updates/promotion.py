"""Record a WABP-scoped signed candidate and invoke the installed application's release lifecycle."""
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shlex
import subprocess
import tempfile
import time

from qualification import HERE, HOST, command, remote
from coordinated import PUBLIC_SCOPE_JS, release_id


def read_monitor():
    with (HERE / "monitor_health.py").open("rb") as code:
        return json.loads(subprocess.check_output(["ssh", "-o", "BatchMode=yes", HOST,
                    "sudo -n env PYTHONDONTWRITEBYTECODE=1 timeout 30 python3 -"], stdin=code))


def wait_for_release_lane():
    deadline = time.monotonic() + 1800
    while True:
        raw = remote("sudo -n cat /run/topomare/pressure-state.json /run/topomare/workload-summary/background-throttle.json")
        decoder = json.JSONDecoder()
        pressure, consumed = decoder.raw_decode(raw)
        throttle = json.loads(raw[consumed:].lstrip())
        now = datetime.now(timezone.utc)
        fresh = all(0 <= (now - datetime.fromisoformat(d["observedAt"].replace("Z","+00:00"))).total_seconds() <= 120
                    for d in (pressure, throttle))
        if (fresh and pressure["ioFullAvg10"] < 5 and not pressure["consecutiveIoSamples"]
                and not pressure["emergencyMode"] and not throttle["starving"] and not throttle["throttled"]):
            return
        if time.monotonic() >= deadline:
            raise RuntimeError("strongsidecar pressure deferred the WABP rollout")
        time.sleep(30)


def stage(source, request):
    wait_for_release_lane()
    rev = request["revision"]
    release = release_id(request)
    folder = "/var/lib/topomare/release-candidate/" + release
    fixture = request.get("qualifiedFixtureRelease", "") if request.get("kind") == "web-media-public" else ""
    if request.get("kind") == "web-media-public" and not re.fullmatch("[a-f0-9]{64}", fixture):
        raise ValueError("public rollout requires a qualified signed fixture release")
    with tempfile.TemporaryDirectory(prefix="wabp-transport-authority-") as tmp:
        src = Path(tmp) / "whatsapp-bot-platform"
        subprocess.run(["git", "init", "-q", str(src)], check=True)
        subprocess.run(["git", "-C", str(src), "fetch", "-q", "--depth=1", "--no-tags", source.as_uri(), rev], check=True)
        subprocess.run(["git", "-C", str(src), "checkout", "-q", "--detach", "FETCH_HEAD"], check=True)
        subprocess.run(["git", "-C", str(src), "remote", "add", "origin", "https://github.com/Batestinha/whatsapp-bot-platform"], check=True)
        images = [{"name": key, "reference": request["images"][role], "digest": request["images"][role].split("@")[1]}
                  for role, key in (("application", "WABP_APPLICATION_IMAGE"), ("console", "WABP_OPERATOR_CONSOLE_IMAGE"))]
        inp = {"schemaVersion": "topomare.service-release-input.v1", "service": "wabp",
               "releaseSetId": release, "createdAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
               "source": {"commit": rev, "tree": command(["git", "rev-parse", "HEAD^{tree}"], cwd=src)}, "images": images}
        (Path(tmp) / "input.json").write_text(json.dumps(inp, sort_keys=True, separators=(",", ":")) + "\n")
        stage = remote('umask 077; mktemp -d "$HOME/wabp-transport-source.XXXXXXXX"')
        if not re.fullmatch(r"/home/strongsidecar/wabp-transport-source\.[A-Za-z0-9]{8}", stage):
            raise ValueError("unexpected scoped release staging directory")
        print("Remote release input", stage, flush=True)
        try:
            subprocess.run(["rsync", "-az", "--bwlimit=4096", tmp + "/", HOST + ":" + stage + "/"], check=True)
            script = r"""
set -euo pipefail
stage=$1
root=$2
fixture=$3
authority=/usr/local/libexec/topomare-host-portability/cli.mjs
profile=/etc/topomare/host-profile.json
install -d -m 0700 "$root"
if [[ ! -f $root/release.json ]]; then
    install -m 0600 "$stage/input.json" "$root/input.json"
    node "$authority" plan-service-release --profile "$profile" --input "$root/input.json" --sources-root "$stage" --output "$root/release.json"
fi
node "$authority" sign-release --profile "$profile" --release "$root/release.json"
if [[ $(readlink -f /etc/topomare/enabled-release-set.json) != "/etc/topomare/release-sets/$(sha256sum "$root/release.json" | cut -d' ' -f1)/release.json" ]]; then
    scope=(--services wabp)
    if [[ -n $fixture ]]; then
        # The authority's per-service staging mode requires a changed source or
        # image. Its full signature and inventory checks also cover an identical set.
        node --input-type=module - "$root/release.json" "$fixture" <<'JS'
import {readFileSync} from 'node:fs';
import {verifySignedRelease, assertActivationScope} from '/usr/local/libexec/topomare-host-portability/release-manager.mjs';
import {validateHostProfile} from '/usr/local/libexec/topomare-host-portability/lib/contract.mjs';
const [file,fixture] = process.argv.slice(2);
const profile=validateHostProfile(JSON.parse(readFileSync('/etc/topomare/host-profile.json')));
const old=await verifySignedRelease('/etc/topomare/enabled-release-set.json',profile,{allowSymlink:true});
const fresh=await verifySignedRelease(file,profile);
__ASSERT_PUBLIC_SCOPE__
assertPublicMediaScope(old,fresh,assertActivationScope(old.release,fresh.release,['wabp']),fixture);
JS
        scope=()
    fi
    timeout 900 node "$authority" stage-release --profile "$profile" --release "$root/release.json" --sources-root "$stage" "${scope[@]}"
fi
""".replace("__ASSERT_PUBLIC_SCOPE__", PUBLIC_SCOPE_JS)
            subprocess.run(["ssh", "-o", "BatchMode=yes", HOST, shlex.join(["sudo", "-n", "bash", "-s", "--", stage, folder, fixture])],
                           input=script, text=True, check=True)
        finally:
            remote("sudo -n rm -rf -- " + shlex.quote(stage))


def activate(request, *options):
    auditing = "--audit-current" in options
    if not auditing:
        wait_for_release_lane()
    # Send only the fixed controller source files over this SSH connection. The privileged
    # interpreter owns the short-lived directory and never imports from the remote checkout.
    bootstrap = """
from pathlib import Path
import json, subprocess, sys, tempfile
with tempfile.TemporaryDirectory(prefix="wabp-release-code-",dir="/run/topomare") as tmp:
    print("Release controller directory",tmp,file=sys.stderr,flush=True)
    files=json.load(sys.stdin)
    for name in ("coordinated.py","monitor_health.py","activate-host.py"):
        (Path(tmp)/name).write_text(files[name])
    subprocess.run([sys.executable,str(Path(tmp)/"activate-host.py"),*sys.argv[1:]],check=True)
"""
    payload = {name:(HERE / name).read_text() for name in ("coordinated.py","monitor_health.py","activate-host.py")}
    # A staged runtime inventory also requires the live canary for older callers.
    seconds = "900" if auditing or "--preflight" in options else "10800"
    args = shlex.join(["sudo","-n","env","PYTHONDONTWRITEBYTECODE=1","timeout",seconds,"python3","-c",bootstrap,
                       json.dumps(request),*options])
    result = subprocess.run(["ssh", "-o", "BatchMode=yes", HOST, args], input=json.dumps(payload), text=True,
                            stdout=subprocess.PIPE if auditing else None, check=True)
    if auditing:
        return json.loads(result.stdout)



def promote(source, request):
    stage(source, request)
    activate(request)
