"""Install a staged, signed WABP-only inventory into the broker's canonical release store."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

CONFIG = Path("/etc/topomare")
ENABLED = CONFIG / "enabled-release-set.json"
ENABLED_SHA = CONFIG / "enabled-release-set.sha256"
STORE = CONFIG / "release-sets"
RECEIPTS = Path("/var/lib/topomare/release-receipts")
ARTIFACTS = Path("/usr/local/libexec/topomare-host-artifacts")
BROKER = ARTIFACTS.parent / "topomare-wabp-lifecycle-broker"
CURRENT = Path("/opt/topomare/wabp/current")
UNIT_NAMES = ("topomare-wabp-coordinated-backup@.service", "topomare-wabp-lifecycle.service", "topomare-wabp-lifecycle.socket")
PROFILE = "/etc/topomare/host-profile.json"
CLI = "/usr/local/libexec/topomare-host-portability/cli.mjs"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def canonical(data):
    return (json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def immutable(path, data, mode=0o440):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o750)
    require(path.parent.resolve() == path.parent and path.parent.stat().st_uid == 0, "indirect or unowned release directory")
    if not path.exists():
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as target:
            temp = Path(target.name)
            try:
                target.write(data)
                target.flush()
                os.fchmod(target.fileno(), mode)
                os.fsync(target.fileno())
                try:
                    os.link(temp, path)
                except FileExistsError:
                    pass
            finally:
                temp.unlink(missing_ok=True)
    metadata = path.lstat()
    require(stat.S_ISREG(metadata.st_mode) and metadata.st_uid == 0 and
            not metadata.st_mode & 0o022 and path.read_bytes() == data, "immutable release file differs: " + str(path))


def signed_inventory(folder, manifest_hash):
    # The installed authority validates the original signature, release profile, exact
    # single-service delta, and produces the canonical per-service environment bytes.
    js = """
import {readFileSync} from 'node:fs';
import {verifySignedRelease, assertActivationScope, releaseEnvironmentContents} from '/usr/local/libexec/topomare-host-portability/release-manager.mjs';
import {validateHostProfile} from '/usr/local/libexec/topomare-host-portability/lib/contract.mjs';
const [candidate,manifestHash] = process.argv.slice(1);
const profile=validateHostProfile(JSON.parse(readFileSync('/etc/topomare/host-profile.json')));
const old=await verifySignedRelease('/etc/topomare/enabled-release-set.json',profile,{allowSymlink:true});
const fresh=await verifySignedRelease(candidate,profile);
if(old.releaseSha256!==fresh.releaseSha256) {
  const changed=assertActivationScope(old.release,fresh.release,['wabp']);
  if(changed.join(',')!=='wabp') throw Error('candidate must change only WABP');
}
console.log(JSON.stringify({previous:old.releaseSha256,hash:fresh.releaseSha256,profileId:profile.profileId,
bundle:fresh.bundle,services:fresh.release.services.map(s=>({name:s.name,dir:profile.services[s.name].releaseName,
  env:releaseEnvironmentContents(s,fresh.releaseSha256,{wabpManifestSha256:s.name==='wabp'?manifestHash:undefined})}))}));
"""
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", js,
                                               str(folder/"release.json"), manifest_hash], text=True))


def broker_binary(image, target):
    with tempfile.TemporaryDirectory(prefix="broker-", dir=target.parent) as tmp:
        cid = subprocess.check_output(["docker", "create", image], text=True).strip()
        require(re.fullmatch("[0-9a-f]{64}", cid), "invalid broker extraction container ID")
        print("Extracting signed WABP broker from " + cid, flush=True)
        try:
            file = Path(tmp) / "broker"
            subprocess.run(["docker", "cp", cid + ":/usr/local/bin/wabp-lifecycle-broker", str(file)], check=True)
            require(file.is_file() and not file.is_symlink() and 0 < file.stat().st_size <= 64*1024*1024, "invalid broker binary")
            data = file.read_bytes()
            immutable(target, data, 0o555)
            return digest(data)
        finally:
            subprocess.run(["docker", "rm", "-v", cid], check=True, stdout=subprocess.DEVNULL)


def prepare(folder, src, manifest_path, request):
    data = manifest_path.read_bytes()
    man_hash = digest(data)
    signed = signed_inventory(folder, man_hash)
    authority = json.loads((folder/"release.json").read_bytes())
    h = signed["hash"]
    store = STORE / h
    service = next(s for s in authority["services"] if s["name"] == "wabp")
    images = {i["name"]: i["reference"] for i in service["images"]}
    m = json.loads(data)
    roles = {"WABP_APPLICATION_IMAGE": m["images"]["application"]["configuredRef"],
             "WABP_OPERATOR_CONSOLE_IMAGE": m["images"]["operatorConsole"]["configuredRef"],
             "WABP_POSTGRES_IMAGE": m["externalImages"]["postgres"]["configuredRef"],
             "WABP_REDIS_IMAGE": m["externalImages"]["redis"]["configuredRef"]}
    require(m["sourceCommit"] == service["source"]["commit"] == request["revision"] and roles == images,
            "WABP manifest differs from staged signed source or images")
    require(roles["WABP_APPLICATION_IMAGE"] == request["images"]["application"] and
            roles["WABP_OPERATOR_CONSOLE_IMAGE"] == request["images"]["console"], "image pair differs from qualified images")
    for s in authority["services"]:
        staged = json.loads((RECEIPTS/s["name"]/(s["source"]["commit"]+"-"+h+".json")).read_bytes())
        require(staged["releaseSetSha256"] == h and staged["gitTree"] == s["source"]["tree"], "missing staged source receipt")
    immutable(store/"release.json", (folder/"release.json").read_bytes())
    bundle = Path(signed["bundle"])
    immutable(store/bundle.relative_to(folder), bundle.read_bytes())
    immutable(store/"release.sha256", ("sha256:"+h+"\n").encode())
    immutable(store/"wabp-release-manifest.json", data)
    immutable(store/"wabp-release-manifest.sha256", ("sha256:"+man_hash+"\n").encode())
    links = {str(ENABLED): str(store/"release.json"), str(ENABLED_SHA): str(store/"release.sha256"),
             str(CURRENT): str(src), str(CONFIG/"wabp/release-manifest.json"): str(store/"wabp-release-manifest.json"),
             str(CONFIG/"wabp/release-manifest.sha256"): str(store/"wabp-release-manifest.sha256")}
    for s in signed["services"]:
        previous = STORE/signed["previous"]/"environments"/(s["name"]+".env")
        target = store/"environments"/(s["name"]+".env")
        immutable(target, s["env"].encode())
        pointer = CONFIG/s["dir"]/"release.env"
        if s["name"] == "wabp":
            links[str(pointer)] = str(target)
        elif pointer.is_symlink() and pointer.resolve() == previous:
            require(previous.read_bytes() == target.read_bytes(), "unrelated service environment would change")
            links[str(pointer)] = str(target)
    binary = ARTIFACTS/h/"wabp-lifecycle-broker"
    binary.parent.mkdir(mode=0o755, exist_ok=True)
    binary_sha = broker_binary(images["WABP_APPLICATION_IMAGE"], binary)
    links[str(BROKER)] = str(binary)
    for unit in UNIT_NAMES:
        path = src/"ops/portability/systemd"/unit
        require(path.resolve() == path and path.is_file() and path.stat().st_uid == 0, "untrusted staged WABP unit")
        links[str(Path("/etc/systemd/system")/unit)] = str(path)
    immutable(RECEIPTS/"host-integrations"/(h+".json"), canonical({
        "schemaVersion": "topomare.host-integration-receipt.v1", "releaseSetSha256": h, "service": "wabp",
        "brokerSha256": binary_sha, "manifestSha256": man_hash, "units": list(UNIT_NAMES)}))
    receipt = {"schemaVersion":"topomare.enabled-release.v1", "releaseSetId":authority["releaseSetId"],
               "releaseSetSha256":h, "profileId":signed["profileId"], "services":[
                   {"name":s["name"], "commit":s["source"]["commit"], "tree":s["source"]["tree"]} for s in authority["services"]]}
    return {"hash":h, "previous":signed["previous"], "manifest":str(store/"wabp-release-manifest.json"),
            "manifestDigest":"sha256:"+man_hash, "links":links, "enabledReceipt":receipt}


def capture(folder, plan):
    previous = {}
    for name in plan["links"]:
        p=Path(name)
        if p.is_symlink():
            previous[name] = os.readlink(p)
        else:
            require(p == CONFIG/"wabp/release.env" and p.is_file() and p.stat().st_uid == 0,
                    "unexpected detached pointer: "+name)
            values = lambda path: dict(line.split("=", 1) for line in path.read_text().splitlines() if line)
            before, after = values(p), values(Path(plan["links"][name]))
            changed = {"WABP_APPLICATION_IMAGE", "WABP_OPERATOR_CONSOLE_IMAGE", "WABP_RELEASE_SOURCE_COMMIT",
                       "WABP_COORDINATED_RELEASE_DIGEST", "WABP_RELEASE_IMAGE_MANIFEST_SHA256"}
            require(before.keys() == after.keys() and all(before[k] == after[k] for k in before.keys() - changed),
                    "detached WABP environment contains independent runtime settings")
            immutable(folder/"previous-release.env", p.read_bytes())
            previous[name] = None
    old_store=STORE/plan["previous"]
    require(previous[str(ENABLED)] == str(old_store/"release.json") and previous[str(ENABLED_SHA)] == str(old_store/"release.sha256"),
            "enabled pointers moved during scoped preparation")
    return previous


@contextmanager
def lifecycle_lock():
    fd = os.open("/run/topomare/wabp/lifecycle.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def select(folder, plan, previous, reverse=False):
    # Check every pointer before writing any, then compare again at each replacement.
    def matches(p, target):
        if target is None:
            return p.is_file() and not p.is_symlink() and p.read_bytes() == (folder/"previous-release.env").read_bytes()
        return p.is_symlink() and os.readlink(p) == target
    def check(p, a, b):
        require(matches(p,a) or matches(p,b), "concurrent change to "+str(p))
    switches=[(Path(name),previous[name],target) for name,target in plan["links"].items()]
    if reverse:
        switches=[(p,b,a) for p,a,b in reversed(switches)]
    for p,a,b in switches:
        check(p,a,b)
    for p,a,b in switches:
        check(p,a,b)
        if matches(p,b):
            continue
        with tempfile.TemporaryDirectory(dir=p.parent) as tmp:
            swap=Path(tmp)/"selection"
            if b is None:
                swap.write_bytes((folder/"previous-release.env").read_bytes())
                swap.chmod(0o440)
            else:
                swap.symlink_to(b)
            os.replace(swap,p)
    if not reverse:
        immutable(RECEIPTS/"enabled"/(plan["hash"]+".json"), canonical(plan["enabledReceipt"]))


def verify():
    result = json.loads(subprocess.check_output(
        ["node", CLI, "verify-service", "--profile", PROFILE, "--service", "wabp"], text=True, timeout=90))
    require(result.get("ok") is True and result.get("service") == "wabp", "WABP authority verification failed")
    return result


def broker_status(console, binding):
    js = """
(async()=>{
 const {UnixLifecycleBrokerClient}=await import('/app/dist/src/platform/operatorConsole/lifecycleBrokerClient.js');
 const result=await UnixLifecycleBrokerClient.fromEnvironment(process.env).request('status',process.argv[1]);
 if(result.status!=='succeeded'||result.exitCode!==0) throw Error(result.output);
})().catch(e=>{console.error(e.message);process.exitCode=1})
"""
    subprocess.run(["docker","exec",console,"node","-e",js,binding],check=True,timeout=20)
