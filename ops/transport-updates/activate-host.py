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

import coordinated
from monitor_health import await_baseline, await_monitor, verified_monitor, CandidateCompatibilityError

ETC = Path("/etc/topomare/wabp")
RUNTIME_ENV = ETC / "runtime.env"
MEDIA_ROLLOUT = "WABP_WEB_MEDIA_ROLLOUT"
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


def manifest_environment(rollout=None):
    env = dict(item.split("=", 1) for item in subprocess.check_output(
        ["bash", "-c", "set -a; . /etc/topomare/wabp/runtime.env; env -0"], text=True).split("\0") if "=" in item)
    env = {k: v for k, v in env.items() if not k.startswith("COMPOSE_") or k == "COMPOSE_INFRA_MODE"}
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if rollout is not None:
        check(rollout == "public", "unsupported release configuration override")
        env[MEDIA_ROLLOUT] = rollout
    return env


def manifest_tool(action, *args, source=SOURCE, rollout=None):
    subprocess.run(["python3", str(source / "ops/release/image_manifest.py"), action, "--mode", "production", "--repo-root", str(source),
                    *map(str, args)], env=manifest_environment(rollout), cwd=source, check=True, timeout=240, stdout=subprocess.DEVNULL)


def check_media_qualification(request, old_coordinated):
    fixture = request.get("qualifiedFixtureRelease")
    check(isinstance(fixture, str) and re.fullmatch("[0-9a-f]{64}", fixture) and
          old_coordinated == "sha256:" + fixture, "active release differs from the qualified fixture")
    check(request["baseImages"] == request["images"] and env_values(RUNTIME_ENV).get(MEDIA_ROLLOUT) == "fixtures",
          "public media promotion requires the active fixture image pair")
    root = RECEIPTS / ("wabp-transport-" + request["revision"][:12])
    deployed = json.loads((root / "deployment.json").read_bytes())
    check(deployed["status"] == "active" and deployed["plan"]["hash"] == fixture and
          deployed["compatibilityVerified"]["fixtureAccounts"] == 2, "fixture release has not completed compatibility")
    path = root / "media-qualification.json"
    check(path.resolve() == path and path.is_file() and path.stat().st_uid == 0 and
          not path.stat().st_mode & 0o022, "fixture media qualification receipt is missing or writable")
    raw = path.read_bytes()
    check(hashlib.sha256(raw).hexdigest() == request.get("qualificationSha256"), "media qualification receipt changed")
    proof = json.loads(raw)
    check(proof.get("status") == "passed" and proof.get("source") == request["revision"] and
          proof.get("images") == request["images"] and proof.get("releaseSetSha256") == fixture,
          "media qualification does not cover the selected release")


def check_public_model(source, previous, candidate):
    # Render with the installed revision's validator and its canonical environment.
    # Only digests leave the subprocess because the Compose model includes private values.
    code = """
import json, sys
from pathlib import Path
source, candidate = map(Path, sys.argv[1:])
sys.path.insert(0, str(source/'ops/release'))
import image_manifest as tool
p = json.loads(candidate.read_bytes())
env = tool.release_environment(source, p['images'], 'production', p['sourceCommit'])
model, digest = tool.render_and_validate_compose(p['images'], source, env, 'production')
flags = model['services']['operator-console']['environment']
if flags.get('WABP_WEB_MEDIA_ROLLOUT') != 'public': raise ValueError('public rollout missing from canonical model')
flags['WABP_WEB_MEDIA_ROLLOUT'] = 'fixtures'
print(json.dumps([digest, tool.sha256_digest(tool.canonical_json_bytes(model))]))
"""
    public, fixture = json.loads(output(["python3", "-c", code, str(source), str(candidate)],
                                        env=manifest_environment("public"), cwd=source, timeout=240))
    model_hash = lambda path: json.loads(path.read_bytes())["compose"]["modelSha256"]
    check(public == model_hash(candidate) and fixture == model_hash(previous) and fixture != public,
          "public promotion changed more than the media rollout setting")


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
        if binding:
            if project in active:
                check(running_binding(project) == binding, "active binding differs from its reviewed descriptor")
            result.append({"file": p.name, "project": project, "running": project in active,
                           "binding": binding, "oldReceipt": receipt})
    check({r["project"] for r in result if r["running"]} == active, "an active account has no reviewed descriptor")
    check(len({r["project"] for r in result}) == len(result), "ambiguous account descriptor")
    return result


def runtime(action, manifest, digest, release_digest, record=None, *, source):
    opts = ["--manifest", manifest, "--manifest-sha256", digest, "--security-overlay", ETC / "compose.security.yaml",
            "--coordinated-release-digest", release_digest, "--action", action]
    if record:
        manifest_tool("account-run", *opts, "--env-root", BINDINGS, "--env-file", record["file"],
                      "--expected-runtime-binding-id", record["binding"], source=source)
    else:
        manifest_tool("console-run", *opts, source=source)


def json_get(url, host):
    req = urllib.request.Request(url, headers={"Host": host})
    with urllib.request.urlopen(req, timeout=4) as r:
        return json.load(r)


def runtime_manifest_sha(source):
    manifest = source / "ops/dependencies/runtime-release.json"
    return hashlib.sha256(manifest.read_bytes()).hexdigest() if manifest.is_file() else None


def verify_live(refs, records, receipt_key, desired=None, broker=False, inventory=None):
    def inspect(project, service, ref):
        ids = output(["docker", "ps", "--filter", "label=com.docker.compose.project=" + project,
                      "--filter", "label=com.docker.compose.service=" + service, "--format", "{{.ID}}"]).splitlines()
        check(len(ids) == 1, "expected one running " + service)
        check(output(["docker", "inspect", "-f", "{{.Config.Image}}", ids[0]]) == ref, "unexpected running " + service + " image")
        if inventory:
            subprocess.run(["docker", "exec", ids[0], "node", "/app/ops/dependencies/runtime-verify.cjs",
                            "--live", inventory], check=True, timeout=30, stdout=subprocess.DEVNULL)
        if desired:
            script = """const fs=require('fs'), [name, want]=process.argv.slice(1);
const got=name==='whatsmeow' ? require('/app/ops/vendor/whatsmeow/provenance.json').version :
JSON.parse(fs.readFileSync('/app/node_modules/'+name+'/package.json')).version;
if(got!==want) process.exit(1)"""
            subprocess.run(["docker", "exec", ids[0], "node", "-e", script, *desired], check=True, timeout=8)
        return ids[0]
    check(json_get("http://127.0.0.1:3100/health", "wabp.topomare.de").get("ok") is True, "console health failed")
    console = inspect("whatsapp-bot-platform", "operator-console", refs["console"])
    if broker:
        for record in records:
            coordinated.broker_status(console, record["binding"])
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


def audit_current():
    authority = coordinated.verify()
    current = env_values(RELEASE_ENV)
    refs = {role: current[key] for role, key in ROLES.items()}
    records = binding_records()
    inventory = runtime_manifest_sha(Path("/opt/topomare/wabp/releases") / authority["commit"])
    verify_live(refs, records, "oldReceipt", None, True, inventory)
    check(current == env_values(RELEASE_ENV) and
          current["WABP_COORDINATED_RELEASE_DIGEST"] == "sha256:" + authority["releaseSetSha256"] and
          current["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] == DIGEST.read_text().strip(),
          "WABP release changed during the live audit")
    return {"status": "healthy", "release": authority["releaseSetId"], "source": authority["commit"],
            "coordinatedDigest": "sha256:" + authority["releaseSetSha256"],
            "manifestDigest": current["WABP_RELEASE_IMAGE_MANIFEST_SHA256"],
            "activeAccounts": sum(r["running"] for r in records), "brokerBindings": len(records),
            "runtimeManifestSha256": inventory}


def apply(request, preflight, prepare_only=False):
    rev = request["revision"]
    check(re.fullmatch("[0-9a-f]{40}", rev), "invalid source commit")
    old, new = request["baseImages"], request["images"]
    check(set(old) == set(new) == set(ROLES), "invalid image pair")
    check(all(re.fullmatch(re.escape(REGISTRY) + "[0-9a-f]{64}", x) for x in new.values()), "invalid candidate image reference")
    public_media = request.get("kind") == "web-media-public"
    release = coordinated.release_id(request)
    folder = RECEIPTS / release
    read = lambda path: json.loads(path.read_bytes())
    journal = folder / "deployment.json"
    prior = read(journal) if journal.exists() else {}
    legacy = bool(prior and "plan" not in prior)
    if legacy:
        check(prior["status"] == "active" and prior["request"] == request, "unexpected legacy release receipt")
        journal = folder / "coordinated-deployment.json"
    state = read(journal) if journal.exists() else {}
    check(not state or state["request"] == request, "existing receipt belongs to a different candidate")
    repair = request.get("kind") == "web-compatibility" or public_media
    runtime_update = request.get("kind") == "runtime-dependencies"
    if state.get("status") == "rolled-back" and (runtime_update or repair or request.get("compatibilityCanary")):
        raise ValueError("candidate already rolled back; a new qualified revision is required")
    desired = None if repair or runtime_update else (request["package"], request["version"])
    inventory = request.get("runtimeManifestSha256")
    if runtime_update:
        check(inventory and request.get("compatibilityCanary") is True, "runtime release requires an inventory and canary")
    if inventory is not None:
        check(re.fullmatch("[0-9a-f]{64}", inventory), "invalid runtime inventory digest")
    else:
        inventory = runtime_manifest_sha(Path("/opt/topomare/wabp/releases") / rev)
    if state.get("status") == "active":
        authority = coordinated.verify()
        if public_media:
            check(authority["releaseSetSha256"] == state["plan"]["hash"] and
                  env_values(RUNTIME_ENV).get(MEDIA_ROLLOUT) == "public", "public media release is not selected")
        verify_live(new, state["accounts"], "newReceipt", desired, True, inventory)
        print("Verified active release " + str(journal), flush=True)
        return
    if not state or state["status"] == "rolled-back":
        if not legacy:
            coordinated.verify()
        current = env_values(RELEASE_ENV)
        base = new if legacy else old
        check(all(current[k] == base[role] for role, k in ROLES.items()), "a different WABP release is active")
        old_digest = DIGEST.read_text().strip()
        old_coordinated = coordinated.ENABLED_SHA.read_text().strip()
        check(old_digest == current["WABP_RELEASE_IMAGE_MANIFEST_SHA256"] and
              old_coordinated == current["WABP_COORDINATED_RELEASE_DIGEST"], "active WABP pointers disagree")
        if public_media:
            check_media_qualification(request, old_coordinated)
        canary = repair or request.get("compatibilityCanary") or inventory
        before = await_baseline(base["console"]) if canary and not preflight else None
        if public_media and before:
            check(verified_monitor(before, before, require_languages=True)["fixtureAccounts"] == 2,
                  "both qualified fixture accounts must still be selected")
        records = binding_records()
        manifest_tool("verify", "--manifest", MANIFEST, "--manifest-sha256", old_digest)
        verify_live(base, records, "oldReceipt", None, not legacy, runtime_manifest_sha(SOURCE))
        if preflight:
            print("Verified current WABP runtime", flush=True)
            return
        src = Path("/opt/topomare/wabp/releases") / rev
        check(src.resolve() == src and read(src/".topomare-source.json")["commit"] == rev, "expected staged WABP source")
        check(runtime_manifest_sha(src) == inventory, "release request differs from the staged runtime inventory")
        man = folder / "staged-wabp-manifest.json"
        rollout = "public" if public_media else None
        if not man.exists():
            manifest_tool("record", "--output", man, "--application-ref", new["application"],
                          "--operator-console-ref", new["console"], source=src, rollout=rollout)
        digest = "sha256:" + hashlib.sha256(man.read_bytes()).hexdigest()
        manifest_tool("verify", "--manifest", man, "--manifest-sha256", digest, source=src, rollout=rollout)
        if public_media:
            check_public_model(src, MANIFEST, man)
        plan = coordinated.prepare(folder, src, man, request)
        check("sha256:"+plan["previous"] == old_coordinated, "enabled release changed during preparation")
        pointers = coordinated.capture(folder, plan)
        for r in records:
            if r["oldReceipt"]:
                r["newReceipt"] = str(Path(r["oldReceipt"]).with_name("mfa-sender-runtime-release." + release + "."
                                     + plan["hash"][:12] + "." + r["project"] + ".production.json"))
        state = {"request":request, "status":"prepared", "accounts":records, "plan":plan,
                 "previousLinks":pointers, "composeSource":str(src), "baseSource":str(SOURCE),
                 "oldManifest":str(MANIFEST.resolve()), "oldDigest":old_digest, "oldCoordinated":old_coordinated,
                 "baseImages":base}
        if before:
            state["compatibilityBefore"] = before
        atomic_file(journal, (json.dumps(state, indent=2) + "\n").encode())
    if prepare_only:
        print("Prepared signed release " + state["plan"]["hash"], flush=True)
        return
    check(not preflight, "incomplete release requires resume")
    plan, records = state["plan"], state["accounts"]
    src, new_man = Path(state["composeSource"]), Path(plan["manifest"])
    digest, new_coordinated = plan["manifestDigest"], "sha256:"+plan["hash"]

    def record_status(status):
        state["status"] = status
        atomic_file(journal, (json.dumps(state, indent=2) + "\n").encode())

    def start(man, sha, coordinated_sha, source):
        subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=60)
        subprocess.run(["systemctl", "restart", "topomare-wabp-lifecycle.service"], check=True, timeout=60)
        runtime("start", man, sha, coordinated_sha, source=source)
        for r in records:
            if r["running"]:
                runtime("recycle", man, sha, coordinated_sha, r, source=source)

    if "compatibilityBefore" in state and state["status"] == "prepared":
        latest = await_baseline(state["baseImages"]["console"])
        if public_media:
            # The image is unchanged. A new upstream Web build can still fail
            # between fixture qualification, preparation and the public switch.
            verified_monitor(state["compatibilityBefore"], latest, require_languages=True)
        state["compatibilityBefore"] = latest
        state["compatibilityStarted"] = int(time.time() * 1000)
    check(active_projects() == {r["project"] for r in records if r["running"]}, "active accounts changed during qualification")
    for r in records:
        if r["running"]:
            check(running_binding(r["project"]) == r["binding"], "active account binding changed")
    try:
        with coordinated.lifecycle_lock():
            if public_media:
                replace_vars(RUNTIME_ENV, {MEDIA_ROLLOUT:"fixtures"}, {MEDIA_ROLLOUT:"public"})
            for r in records:
                if not r["oldReceipt"]:
                    continue
                old_receipt = read(Path(r["oldReceipt"]))
                path = Path(r["newReceipt"])
                replace_vars(BINDINGS / r["file"], {MFA_KEY:r["oldReceipt"]}, {MFA_KEY:str(path)})
                if not path.exists():
                    major, minor, patch = map(int, old_receipt["version"].split("+")[0].split("."))
                    manifest_tool("mfa-receipt", "--manifest", new_man, "--manifest-sha256", digest,
                                  "--env-root", BINDINGS, "--env-file", r["file"], "--output", path,
                                  "--delivery-url", next(route["deliveryUrl"] for route in old_receipt["componentEvidence"]["deliveryRoutes"]
                                                         if route["purpose"] == "TOPOMARE_LOGIN_OTP"),
                                  "--release-id", release, "--version", f"{major}.{minor}.{patch+1}+transport.{rev[:12]}",
                                  source=src)
                check(read(path)["artifactSha256"] == digest.removeprefix("sha256:"), "MFA receipt does not bind candidate manifest")
            record_status("switching")
            if plan.get("securityOverlay"):
                coordinated.select_security_overlay(folder, plan["securityOverlay"])
            coordinated.select(folder, plan, state["previousLinks"])
            coordinated.verify()
            start(new_man, digest, new_coordinated, src)
        await_live(new, records, "newReceipt", desired, True, inventory)
        if public_media:
            flag = output(["docker", "exec", "whatsapp-bot-platform-operator-console-1", "printenv", MEDIA_ROLLOUT])
            check(flag == "public", "running console did not select public media")
            # The monitor schedules a full suite on image changes. A configuration
            # promotion preserves that exact digest and its two-fixture report.
            current = await_baseline(new["console"])
            state["compatibilityVerified"] = {
                **verified_monitor(state["compatibilityBefore"], current, require_languages=True),
                "qualifiedFixtureRelease": request["qualifiedFixtureRelease"],
            }
        elif "compatibilityBefore" in state:
            state["compatibilityVerified"] = await_monitor(state["compatibilityBefore"], new["console"], state["compatibilityStarted"],
                                                          require_languages=bool(inventory))
        record_status("active")
        print("Signed WABP release, broker and provider readiness verified: " + str(journal), flush=True)
    except BaseException as failure:
        if isinstance(failure, CandidateCompatibilityError):
            state["compatibilityFailure"] = failure.evidence
        with coordinated.lifecycle_lock():
            if public_media:
                replace_vars(RUNTIME_ENV, {MEDIA_ROLLOUT:"public"}, {MEDIA_ROLLOUT:"fixtures"})
            for r in records:
                if r["oldReceipt"]:
                    replace_vars(BINDINGS / r["file"], {MFA_KEY:r["newReceipt"]}, {MFA_KEY:r["oldReceipt"]})
            if state["status"] == "switching":
                if plan.get("securityOverlay"):
                    coordinated.remove_runtime_companion(new["console"])
                    coordinated.select_security_overlay(folder, plan["securityOverlay"], reverse=True)
                coordinated.select(folder, plan, state["previousLinks"], reverse=True)
                start(state["oldManifest"], state["oldDigest"], state["oldCoordinated"], Path(state["baseSource"]))
        if state["status"] == "switching":
            await_live(state["baseImages"], records, "oldReceipt", None, not legacy, runtime_manifest_sha(Path(state["baseSource"])))
        record_status("rolled-back")
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("request")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--prepare-only", action="store_true")
    parser.add_argument("--audit-current", action="store_true")
    args = parser.parse_args()
    def interrupted(signum, frame):
        raise RuntimeError("activation interrupted")
    signal.signal(signal.SIGTERM, interrupted)
    lock = Path("/run/lock/wabp-transport-release.lock")
    with lock.open("a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        if args.audit_current:
            print(json.dumps(audit_current()), flush=True)
        else:
            apply(json.loads(args.request), args.preflight, args.prepare_only)
