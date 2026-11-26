"""Activate an already qualified image pair via WABP's production manifest and account lifecycle."""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time
import urllib.request

ETC = Path("/etc/topomare/wabp")
SOURCE = Path("/opt/topomare/wabp/current").resolve()
BINDINGS = ETC / "runtime-bindings"
MANIFEST = ETC / "release-manifest.json"
DIGEST = ETC / "release-manifest.sha256"
RELEASE_ENV = ETC / "release.env"
TOOL = SOURCE / "ops/release/image_manifest.py"
RECEIPTS = Path("/var/lib/topomare/release-candidate")
MFA_KEY = "TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE"
ROLES = {"application": "WABP_APPLICATION_IMAGE", "console": "WABP_OPERATOR_CONSOLE_IMAGE"}
REGISTRY = "169.254.74.1:5055/topomare/wabp-transport-updates@sha256:"


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def output(args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def env_values(path):
    return dict((k, v.strip().strip('"').strip("'")) for line in path.read_text().splitlines()
                if not line.startswith("#") and "=" in line for k, v in [line.split("=", 1)])


def atomic_file(path, data, metadata=None):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            if metadata:
                os.fchown(f.fileno(), metadata.st_uid, metadata.st_gid)
                os.fchmod(f.fileno(), metadata.st_mode & 0o777)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def replace_vars(path, before, after):
    values = env_values(path)
    check(all(values.get(k) in (v, after[k]) for k, v in before.items()), "concurrent change to " + str(path))
    lines = path.read_text().splitlines(keepends=True)
    for key, value in after.items():
        matches = [n for n, s in enumerate(lines) if s.startswith(key + "=")]
        check(len(matches) == 1, "expected one release value for " + key)
        lines[matches[0]] = key + "=" + value + "\n"
    atomic_file(path, "".join(lines).encode(), path.stat())


def link(path, before, after):
    check(path.is_symlink() and str(path.resolve()) in (before, after), "concurrent pointer change: " + str(path))
    if str(path.resolve()) == after:
        return
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        swap = Path(tmp) / "link"
        swap.symlink_to(after)
        os.replace(swap, path)


def manifest_tool(action, *args):
    env = dict(item.split("=", 1) for item in subprocess.check_output(
        ["bash", "-c", "set -a; . /etc/topomare/wabp/runtime.env; env -0"], text=True).split("\0") if "=" in item)
    env = {k: v for k, v in env.items() if not k.startswith("COMPOSE_") or k == "COMPOSE_INFRA_MODE"}
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    subprocess.run(["python3", str(TOOL), action, "--mode", "production", "--repo-root", str(SOURCE),
                    *map(str, args)], env=env, cwd=SOURCE, check=True, timeout=240, stdout=subprocess.DEVNULL)


def active_projects():
    names = output(["docker", "ps", "--filter", "label=com.docker.compose.service=bot",
                    "--format", '{{.Label "com.docker.compose.project"}}']).splitlines()
    return {p for p in names if p.startswith("wa-bot-")}


def running_binding(project):
    ids = output(["docker", "ps", "--filter", "label=com.docker.compose.project=" + project,
                  "--filter", "label=com.docker.compose.service=bot", "--format", "{{.ID}}"]).splitlines()
    check(len(ids) == 1, "expected one active account runtime for " + project)
    binding = output(["docker", "exec", ids[0], "printenv", "RUNTIME_BINDING_ID"], timeout=8)
    check(bool(binding), "active account has no broker-resolved binding")
    return binding


def binding_records():
    spec = importlib.util.spec_from_file_location("image_manifest", TOOL)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    active = active_projects()
    result = []
    for p in sorted(BINDINGS.glob(".env.bot-*")):
        values = m.parse_account_env(p)
        project, _, binding, _ = m.validate_account_env(values)
        receipt = values.get(MFA_KEY, "")
        if project in active or receipt:
            if project in active:
                check(running_binding(project) == binding, "active binding differs from its reviewed descriptor")
            result.append({"file": p.name, "project": project, "running": project in active,
                           "binding": binding, "oldReceipt": receipt})
    check({r["project"] for r in result if r["running"]} == active, "an active account has no reviewed descriptor")
    check(len({r["project"] for r in result}) == len(result), "ambiguous account descriptor")
    return result


def runtime(action, manifest, digest, coordinated, record=None):
    opts = ["--manifest", manifest, "--manifest-sha256", digest, "--security-overlay", ETC / "compose.security.yaml",
            "--coordinated-release-digest", coordinated, "--action", action]
    if record:
        manifest_tool("account-run", *opts, "--env-root", BINDINGS, "--env-file", record["file"],
                      "--expected-runtime-binding-id", record["binding"])
    else:
        manifest_tool("console-run", *opts)


def json_get(url, host):
    req = urllib.request.Request(url, headers={"Host": host})
    with urllib.request.urlopen(req, timeout=4) as r:
        return json.load(r)


def verify_live(refs, records, receipt_key, desired=None):
    def inspect(project, service, ref):
        ids = output(["docker", "ps", "--filter", "label=com.docker.compose.project=" + project,
                      "--filter", "label=com.docker.compose.service=" + service, "--format", "{{.ID}}"]).splitlines()
        check(len(ids) == 1, "expected one running " + service)
        check(output(["docker", "inspect", "-f", "{{.Config.Image}}", ids[0]]) == ref, "unexpected running " + service + " image")
        if desired:
            script = """const fs=require('fs'), [name, want]=process.argv.slice(1);
const got=name==='whatsmeow' ? require('/app/ops/vendor/whatsmeow/provenance.json').version :
JSON.parse(fs.readFileSync('/app/node_modules/'+name+'/package.json')).version;
if(got!==want) process.exit(1)"""
            subprocess.run(["docker", "exec", ids[0], "node", "-e", script, *desired], check=True, timeout=8)
        return ids[0]
    check(json_get("http://127.0.0.1:3100/health", "wabp.topomare.de").get("ok") is True, "console health failed")
    inspect("whatsapp-bot-platform", "operator-console", refs["console"])
    for r in records:
        if not r["running"]:
            continue
        cid = inspect(r["project"], "bot", refs["application"])
        # Use the established account's own loopback interface; this sends no messages.
        script = """const u=new URL(process.env.APP_BASE_URL);u.hostname='127.0.0.1';u.pathname='/ready';
fetch(u,{signal:AbortSignal.timeout(4000)}).then(async r=>{
  const x=await r.json();
  if(!r.ok || !x.ok || !x.whatsappReady) process.exit(1);
  const components=x.transport.components;
  console.log(JSON.stringify({connected:components.filter(c=>c.ready && c.connected).map(c=>c.providerId),
    idle:components.filter(c=>c.role==='feature' && c.state==='idle' && c.message?.includes('starts on demand')).map(c=>c.providerId)}));
}).catch(()=>process.exit(1))"""
        providers = json.loads(output(["docker", "exec", cid, "node", "-e", script], timeout=8))
        check(set(r.setdefault("readyProviders", providers["connected"])) <= set(providers["connected"] + providers["idle"]),
              "previously connected WhatsApp providers have not recovered")
        if r.get(receipt_key):
            receipt = json.loads(Path(r[receipt_key]).read_bytes())
            ready = json_get(receipt["loopbackOrigin"] + receipt["readinessPath"], receipt["readinessHost"])
            check(ready["releaseReceiptSha256"] == receipt["receiptSha256"] and
                  ready["artifactSha256"] == receipt["artifactSha256"], "MFA readiness has a different release receipt")


def await_live(*args):
    end = time.monotonic() + 180
    while True:
        try:
            return verify_live(*args)
        except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as exc:
            if time.monotonic() >= end:
                raise RuntimeError("live provider checks did not recover") from exc
            time.sleep(5)


def compatibility_snapshot():
    # Only project build identifiers, fixture presence and incident keys from the monitor.
    query = """SELECT jsonb_build_object('image', v->'consoleImage', 'at', v->'checkedAt',
      'build', v->'published', 'tested', v->'testedBuilds', 'offlineAt', v->'suitesCheckedAt',
      'issues', ARRAY(SELECT jsonb_object_keys(v->'issues')),
      'accounts', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a->'sessionId',
        'fixture', COALESCE(length(a->>'groupName')>0, false), 'viewport', a->'viewportBuild',
        'probes', a->'probesBuild', 'issues', ARRAY(SELECT jsonb_object_keys(a->'issues')))), '[]'::jsonb)
        FROM jsonb_array_elements(v->'accounts') a))
      FROM (SELECT "valueJson" AS v FROM "BotSetting" WHERE key='whatsappWeb.compatibility.report.v1') report;"""
    row = output(["docker", "exec", "-i", "whatsapp-bot-platform-postgres-1", "sh", "-c",
                  'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" '
                  '-d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"'], input=query, timeout=12)
    return json.loads(row) if row else {}


def qualify_monitor(before, after):
    """Accept a fresh run only if it exercised the established accounts and resolved test failures."""
    check(after.get("build") in (after.get("tested") or []) and after.get("offlineAt"),
          "candidate has no passing offline result for the published Web build")
    check(not after["issues"], "candidate compatibility suites or monitor setup failed")
    accounts = {a["id"]: a for a in after["accounts"]}
    check(accounts and set(accounts) == {a["id"] for a in before["accounts"]},
          "compatibility account selection changed during qualification")
    check(any(a["fixture"] for a in accounts.values()), "no live group fixture was exercised")
    for previous in before["accounts"]:
        account = accounts[previous["id"]]
        issues = set(account["issues"])
        check(not issues - set(previous["issues"]), "new live compatibility incident on candidate")
        check(not any(i == "viewport" or i.startswith("probe:") for i in issues),
              "live regression persists on candidate")
        if previous["fixture"] or account["fixture"]:
            check(account["fixture"] and account["viewport"] and "viewportSession" not in issues,
                  "fixture group journey could not run on candidate")
        if any(i.startswith("probe:") for i in previous["issues"]):
            check(account["probes"] and "probeSession" not in issues, "probe repair could not be verified")


def await_monitor(before, image, started):
    deadline = time.monotonic() + 65 * 60
    while time.monotonic() < deadline:
        report = compatibility_snapshot()
        if (report.get("image") == image and report.get("at", 0) >= started and
                (report.get("offlineAt") or 0) >= started):
            qualify_monitor(before, report)
            return {"checkedAt": report["at"], "webBuild": report["build"],
                    "fixtureAccounts": sum(bool(a["fixture"]) for a in report["accounts"])}
        time.sleep(20)
    raise RuntimeError("candidate compatibility monitor did not return a fresh report")


def apply(request, preflight):
    rev = request["revision"]
    check(re.fullmatch("[0-9a-f]{40}", rev), "invalid source commit")
    old, new = request["baseImages"], request["images"]
    check(set(old) == set(new) == set(ROLES), "invalid image pair")
    check(all(re.fullmatch(re.escape(REGISTRY) + "[0-9a-f]{64}", x) for x in new.values()), "invalid candidate image reference")
    release = "wabp-transport-" + rev[:12]
    folder = RECEIPTS / release
    journal = folder / "deployment.json"
    read = lambda p: json.loads(p.read_bytes())
    if not preflight:
        authority = read(folder / "release.json")
        service = next(s for s in authority["services"] if s["name"] == "wabp")
        signed_images = {image["name"]: image["reference"] for image in service["images"]}
        check(service["source"]["commit"] == rev and all(signed_images.get(key) == new[role]
              for role, key in ROLES.items()), "signed WABP inventory does not match the qualified images")
    state = read(journal) if journal.exists() else {}
    check(not state or state["request"] == request, "existing receipt belongs to a different candidate")
    repair = request.get("kind") == "web-compatibility"
    desired = None if repair else (request["package"], request["version"])
    if state.get("status") == "active":
        verify_live(new, state["accounts"], "newReceipt", desired)
        print("Verified active release " + str(journal))
        return
    coordinated = Path("/etc/topomare/enabled-release-set.sha256").read_text().strip()
    current = env_values(RELEASE_ENV)
    check(current["WABP_COORDINATED_RELEASE_DIGEST"] == coordinated, "coordinated release changed")
    # This host uses the WABP-specific release.env. A fleet-managed release.env
    # must be promoted by the fleet release owner.
    check(not RELEASE_ENV.is_symlink(), "the coordinated release manager owns WABP promotion")
    if not state or state.get("status") == "rolled-back":
        check(all(current[k] == old[role] for role, k in ROLES.items()), "a different WABP release is active")
        old_digest = DIGEST.read_text().strip()
        check(old_digest == current["WABP_RELEASE_IMAGE_MANIFEST_SHA256"], "active manifest pointers disagree")
        records = binding_records()
        manifest_tool("verify", "--manifest", MANIFEST, "--manifest-sha256", old_digest)
        verify_live(old, records, "oldReceipt")
        if preflight:
            print("Active console, account transports, WABP manifest and MFA readiness verified")
            return
        folder.mkdir(mode=0o700, exist_ok=True)
        for r in records:
            if r["oldReceipt"]:
                r["newReceipt"] = str(Path(r["oldReceipt"]).with_name("mfa-sender-runtime-release." + release + "." + r["project"] + ".production.json"))
        state = {"request": request, "status": "prepared", "accounts": records, "coordinated": coordinated,
                 "composeSource": str(SOURCE), "oldManifest": str(MANIFEST.resolve()),
                 "oldDigestFile": str(DIGEST.resolve()), "oldDigest": old_digest}
        if repair or request.get("compatibilityCanary"):
            before = compatibility_snapshot()
            check(before.get("image") == old["console"] and before.get("accounts"), "baseline monitor unavailable")
            state["compatibilityBefore"] = before
            state["compatibilityStarted"] = int(time.time() * 1000)
        atomic_file(journal, (json.dumps(state, indent=2) + "\n").encode())
    check(not preflight, "incomplete release requires resume")
    check(state["coordinated"] == coordinated and state["composeSource"] == str(SOURCE), "deployment base changed")
    records = state["accounts"]
    check(active_projects() == {r["project"] for r in records if r["running"]}, "active accounts changed during qualification")
    for r in records:
        if r["running"]:
            binding = running_binding(r["project"])
            check(r.setdefault("binding", binding) == binding, "active binding changed during qualification")
    new_man = folder / "manifest.json"
    new_sha = folder / "manifest.sha256"
    for ref in set(new.values()):
        subprocess.run(["docker", "pull", "--quiet", ref], check=True, timeout=180)
        actual = output(["docker", "image", "inspect", "-f", '{{index .Config.Labels "org.opencontainers.image.revision"}}', ref])
        check(actual == rev, "qualified image revision mismatch")
    if not new_man.exists():
        manifest_tool("record", "--output", new_man, "--application-ref", new["application"], "--operator-console-ref", new["console"])
    data = read(new_man)["images"]
    check(data["application"]["configuredRef"] == new["application"] and data["operatorConsole"]["configuredRef"] == new["console"], "image pair mismatch")
    digest = "sha256:" + hashlib.sha256(new_man.read_bytes()).hexdigest()
    manifest_tool("verify", "--manifest", new_man, "--manifest-sha256", digest)
    if not new_sha.exists():
        atomic_file(new_sha, (digest + "\n").encode())
    check(new_sha.read_text().strip() == digest, "candidate digest file mismatch")
    old_vars = {key: old[role] for role, key in ROLES.items()}
    new_vars = {key: new[role] for role, key in ROLES.items()}
    old_vars["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] = state["oldDigest"]
    new_vars["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] = digest

    def record_status(status):
        state["status"] = status
        atomic_file(journal, (json.dumps(state, indent=2) + "\n").encode())

    def switch(reverse):
        prev, next_ = (new_vars, old_vars) if reverse else (old_vars, new_vars)
        replace_vars(RELEASE_ENV, prev, next_)
        for path, a, b in [(MANIFEST, state["oldManifest"], str(new_man)), (DIGEST, state["oldDigestFile"], str(new_sha))]:
            link(path, b if reverse else a, a if reverse else b)

    def start(man, sha):
        subprocess.run(["systemctl", "try-restart", "topomare-wabp-lifecycle.service"], check=True, timeout=60)
        runtime("start", man, sha, coordinated)
        for r in records:
            if r["running"]:
                runtime("recycle", man, sha, coordinated, r)

    try:
        for r in records:
            if not r["oldReceipt"]:
                continue
            old_receipt = read(Path(r["oldReceipt"]))
            path = Path(r["newReceipt"])
            replace_vars(BINDINGS / r["file"], {MFA_KEY: r["oldReceipt"]}, {MFA_KEY: str(path)})
            if not path.exists():
                major, minor, patch = map(int, old_receipt["version"].split("+")[0].split("."))
                manifest_tool("mfa-receipt", "--manifest", new_man, "--manifest-sha256", digest,
                              "--env-root", BINDINGS, "--env-file", r["file"], "--output", path,
                              "--delivery-url", next(route["deliveryUrl"] for route in old_receipt["componentEvidence"]["deliveryRoutes"]
                                                     if route["purpose"] == "TOPOMARE_LOGIN_OTP"),
                              "--release-id", release, "--version", f"{major}.{minor}.{patch+1}+transport.{rev[:12]}")
            check(read(path)["artifactSha256"] == digest.removeprefix("sha256:"), "MFA receipt does not bind candidate manifest")
        record_status("switching")
        switch(False)
        start(new_man, digest)
        await_live(new, records, "newReceipt", desired)
        if "compatibilityBefore" in state:
            state["compatibilityVerified"] = await_monitor(state["compatibilityBefore"], new["console"], state["compatibilityStarted"])
        record_status("active")
        print("WABP release and provider readiness verified: " + str(journal), flush=True)
    except BaseException:
        for r in records:
            if r["oldReceipt"]:
                replace_vars(BINDINGS / r["file"], {MFA_KEY: r["newReceipt"]}, {MFA_KEY: r["oldReceipt"]})
        if state["status"] == "switching":
            switch(True)
            start(state["oldManifest"], state["oldDigest"])
            await_live(old, records, "oldReceipt")
        record_status("rolled-back")
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("request", nargs="?")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--compatibility-status", action="store_true")
    args = parser.parse_args()
    if args.compatibility_status:
        print(json.dumps(compatibility_snapshot(), separators=(",", ":")))
        raise SystemExit(0)
    def interrupted(signum, frame):
        raise RuntimeError("activation interrupted")
    signal.signal(signal.SIGTERM, interrupted)
    lock = Path("/run/lock/wabp-transport-release.lock")
    with lock.open("a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        apply(json.loads(args.request), args.preflight)
