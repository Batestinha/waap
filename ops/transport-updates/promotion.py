"""Record a WABP-scoped signed candidate and invoke the installed application's release lifecycle."""
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shlex
import subprocess
import tempfile

from qualification import HERE, HOST, command, remote


def promote(source, request):
    rev = request["revision"]
    release = "wabp-transport-" + rev[:12]
    folder = "/var/lib/topomare/release-candidate/" + release
    seconds = 5000 if request.get("kind") == "web-compatibility" or request.get("compatibilityCanary") else 720
    args = f"sudo -n env PYTHONDONTWRITEBYTECODE=1 timeout {seconds} python3 - " + shlex.quote(json.dumps(request))
    # The canonical fleet activation command also rewrites links for unrelated
    # apps. This installation runs per-app WABP releases. Sign the image inventory
    # and use WABP's scoped manifest/lifecycle entry points for the actual roll.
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
authority=/usr/local/libexec/topomare-host-portability/cli.mjs
profile=/etc/topomare/host-profile.json
install -d -m 0700 "$root"
if [[ ! -f $root/release.json ]]; then
    install -m 0600 "$stage/input.json" "$root/input.json"
    node "$authority" plan-service-release --profile "$profile" --input "$root/input.json" --sources-root "$stage" --output "$root/release.json"
fi
node "$authority" sign-release --profile "$profile" --release "$root/release.json"
"""
            subprocess.run(["ssh", "-o", "BatchMode=yes", HOST, shlex.join(["sudo", "-n", "bash", "-s", "--", stage, folder])],
                           input=script, text=True, check=True)
        finally:
            remote("sudo -n rm -rf -- " + shlex.quote(stage))
    with (HERE / "activate-host.py").open("rb") as code:
        subprocess.run(["ssh", "-o", "BatchMode=yes", HOST, args], stdin=code, check=True)
