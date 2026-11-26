"""Prepare one candidate inside a disposable WABP checkout. Never publishes it."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tarfile
import tempfile

sys.dont_write_bytecode = True
from releases import MODULE, NATIVE, NPM, PROVENANCE, PROXY, REGISTRY, discover, read_json, read_url

GIT_ENV = {**{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
           "GIT_AUTHOR_NAME": "WABP", "GIT_COMMITTER_NAME": "WABP",
           "GIT_AUTHOR_EMAIL": "transport@localhost", "GIT_COMMITTER_EMAIL": "transport@localhost"}


class PatchConflict(ValueError):
    """The current production pin should be kept until an overlap is resolved."""


def git(cwd, *args, check=True):
    return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=cwd,
                          env=GIT_ENV, stdout=subprocess.PIPE, check=check)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def tree_digest(root):
    records = [{"path": p.relative_to(root).as_posix(), "sha256": sha256(p.read_bytes())}
               for p in sorted((p for p in root.rglob("*") if p.is_file()),
                               key=lambda p: p.relative_to(root).as_posix())]
    # Same JSON representation as encoding/json in the existing Go verifier.
    doc = json.dumps(records, ensure_ascii=False, separators=(",", ":"))
    for c in ("<", ">", "&", "\u2028", "\u2029"):
        doc = doc.replace(c, "\\u%04x" % ord(c))
    return sha256(doc.encode())


def npm_source(package, version, dest, locked=None):
    meta = json.loads(read_url(REGISTRY + package + "/" + version))
    dist = meta["dist"]
    if (meta["name"], meta["version"]) != (package, version) or not dist["tarball"].startswith(REGISTRY):
        raise ValueError("unexpected npm package identity or registry")
    if locked and (dist["integrity"], dist["tarball"]) != (locked["integrity"], locked["resolved"]):
        raise ValueError("installed release differs from its npm lock")
    data = read_url(dist["tarball"], limit=48 * 1024 * 1024)
    if dist["integrity"] != "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode():
        raise ValueError("npm archive integrity mismatch")
    dest.mkdir(parents=True)
    total = 0
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for item in archive:
            path = PurePosixPath(item.name)
            if path.parts == ("package",) and item.isdir():
                continue
            if (len(path.parts) < 2 or path.parts[0] != "package" or ".." in path.parts
                    or any(p.lower() == ".git" for p in path.parts) or "\\" in item.name):
                raise ValueError("unsafe npm package path")
            target = dest.joinpath(*path.parts[1:])
            if item.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            total += item.size
            if not item.isreg() or total > 200 * 1024 * 1024:
                raise ValueError("unexpected npm archive entry")
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as output:
                shutil.copyfileobj(archive.extractfile(item), output)
            target.chmod(0o755 if item.mode & 0o111 else 0o644)
    return dist["integrity"]


def go_source(cache, version):
    env = dict(os.environ, GOWORK="off", GO111MODULE="on", GOTOOLCHAIN="local",
               GOMODCACHE=str(cache), GOPROXY="https://proxy.golang.org", GOSUMDB="sum.golang.org",
               GOPRIVATE="", GONOSUMDB="", GONOPROXY="", GOFLAGS="-modcacherw")
    data = json.loads(subprocess.check_output(["go", "mod", "download", "-json", MODULE + "@" + version],
                                              cwd=cache.parent, env=env))
    if (data["Path"], data["Version"]) != (MODULE, version) or not data["Sum"] or not data["GoModSum"]:
        raise ValueError("unexpected Go module download")
    return data


def commit_tree(repo, module):
    git(repo, "add", "-f", "-A", "--", module)
    git(repo, "commit", "-qm", "Transport snapshot", "--allow-empty")
    return git(repo, "rev-parse", "HEAD").stdout.decode().strip()


def covered_conflicts(name, label, files, *, absorbed=False):
    """Return the regression groups to run on the pristine upstream package."""
    if not files:
        return set()
    if name == "whatsapp-web.js":
        issue = label.removesuffix(".patch").split("+")[-1]
        witnesses = {
            "addressbook": {"src/Client.js"},
            "forwarding": {"src/util/Injected/Utils.js"},
            "contact-actions": {"src/structures/Contact.js"},
            "missing-contact-lid": {"src/structures/Contact.js"},
            "identifiers": {"src/structures/Base.js", "src/util/Injected/Utils.js"},
        }
        return {issue} if issue in witnesses and (absorbed or files <= witnesses[issue]) else set()
    if name == "baileys":
        witnesses = {"lib/Socket/socket.js": "pairing", "lib/Utils/generics.js": "version-cache"}
        return {witnesses[f] for f in files & witnesses.keys()} if absorbed or files <= witnesses.keys() else set()
    witnesses = {
        "0001-topomare-protocol-and-contact-support.patch": ("event-response", {"msgsecret.go", "errors.go"}),
        "0002-complete-module-archive-checksums.patch": ("checksums", {"go.sum"}),
        "0004-contact-username-bootstrap.patch": ("contact-migration", {
            "store/sqlstore/container.go", "store/sqlstore/upgrades/wabp_columns.go"}),
        "0005-bounded-handler-queue.patch": ("handler-queue", {"client.go"}),
    }
    issue, paths = witnesses.get(Path(label).name, (None, set()))
    return {issue} if issue and (absorbed or files <= paths) else set()


def replay(repo, module, old, new, patches, name):
    """Reconstruct the old patch series and three-way replay each step on the new release."""
    repo.mkdir()
    git(repo, "init", "-q")
    (repo / ".git/info/attributes").write_text("* -filter -text merge=text\n")
    dest = repo / module
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(old, dest)
    before = commit_tree(repo, module)
    shutil.rmtree(dest)
    shutil.copytree(new, dest)
    current = commit_tree(repo, module)
    results = []
    proofs = set()
    for label, patch in patches:
        git(repo, "checkout", "-q", "--detach", before)
        directory = ["--directory=" + module] if name == "whatsmeow" else []
        git(repo, "apply", "--binary", "--whitespace=nowarn", *directory, str(patch))
        after = commit_tree(repo, module)
        merge = ["merge-tree", "--write-tree", "--no-messages", "--name-only", "--merge-base=" + before]
        result = git(repo, *merge, current, after, check=False)
        if result.returncode:
            if result.returncode != 1:
                raise ValueError("could not merge transport patch")
            prefix = module + "/"
            conflict_paths = result.stdout.decode().splitlines()[1:]
            if not conflict_paths or not all(p.startswith(prefix) for p in conflict_paths):
                raise ValueError("unexpected merge conflict paths")
            files = {p[len(prefix):] for p in conflict_paths}
            groups = covered_conflicts(name, label, files)
            if not groups:
                raise PatchConflict(f"{label} requires review: {', '.join(sorted(files))}")
            proofs.update(groups)
            print(f"{label}: testing upstream behavior at conflicts in {', '.join(sorted(files))}", flush=True)
            result = git(repo, *merge, "-Xours", current, after)
        merged = result.stdout.decode().splitlines()[0]
        git(repo, "checkout", "-q", "--detach", current)
        git(repo, "read-tree", "--reset", "-u", merged)
        relative = ["--relative=" + module] if name == "whatsmeow" else []
        diff = git(repo, "diff", "--cached", "--binary", "--full-index", "--no-renames",
                   *relative, "HEAD", "--", module).stdout
        if not diff:
            paths = git(repo, "diff", "--name-only", "--relative=" + module,
                        before, after, "--", module).stdout.decode().splitlines()
            proofs.update(covered_conflicts(name, label, set(paths), absorbed=True))
        results.append((label, diff))
        current = commit_tree(repo, module)
        before = after
    return dest, results, proofs


def prepare_npm(root, scratch, name, old, new):
    package = NPM[name]
    module = "node_modules/" + package
    lock = read_json(root / "package-lock.json")["packages"][module]
    npm_source(package, old, scratch / "old", lock)
    integrity = npm_source(package, new, scratch / "new")
    prefix = package.replace("/", "+") + "+" + old
    directory = root / "patches"
    patches = [(p.name, p) for p in sorted(directory.glob(prefix + "*.patch"))
               if p.name[len(prefix):].startswith((".", "+"))]
    _, results, proofs = replay(scratch / "git", module, scratch / "old", scratch / "new", patches, name)
    subprocess.run(["npm", "install", "--package-lock-only", "--ignore-scripts", "--save-exact",
                    "--no-audit", "--no-fund", "--registry=" + REGISTRY, package + "@" + new],
                   cwd=root, check=True, env=dict(os.environ, npm_config_cache=str(scratch / "npm-cache")))
    locked = read_json(root / "package-lock.json")["packages"][module]
    if (locked["version"], locked["integrity"]) != (new, integrity):
        raise ValueError("updated lockfile did not select the verified upstream archive")
    for label, data in results:
        (directory / label).unlink()
        if data:
            (directory / label.replace(prefix, package.replace("/", "+") + "+" + new, 1)).write_bytes(data)
    return proofs


def prepare_go(root, scratch, old, new):
    meta = read_json(root / PROVENANCE)
    cache = scratch / "gomod"
    original, candidate = (go_source(cache, v) for v in (old, new))
    source = root / meta["sourceDirectory"]
    verifier = root / PROVENANCE.parent / "verify.go"
    # Authenticate the installed baseline, including its ordered patch bytes.
    def verify(zip_path):
        subprocess.run(["go", "run", str(verifier), "--upstream-zip", zip_path], cwd=root, check=True)
    verify(original["Zip"])
    pristine = Path(candidate["Dir"])
    if sha256((pristine / meta["license"]["path"]).read_bytes()) != meta["license"]["sha256"]:
        raise ValueError("upstream license changed and requires review")
    directory = root / PROVENANCE.parent
    patches = [(p["path"], directory / p["path"]) for p in meta["patches"]]
    merged, results, proofs = replay(scratch / "git", "module", Path(original["Dir"]), pristine, patches, "whatsmeow")
    for old_test in source.rglob("*_test.go"):
        rel = old_test.relative_to(source)
        if not (Path(original["Dir"]) / rel).exists():
            candidate_test = merged / rel
            if not candidate_test.is_file() or old_test.read_bytes() != candidate_test.read_bytes():
                raise PatchConflict(f"local Go regression would be lost or altered: {rel}")
    old_upstream = meta["upstream"]
    archive_hash = sha256(Path(candidate["Zip"]).read_bytes())
    meta["upstream"] = {"url": f"{PROXY}/@v/{new}.zip", "sha256": archive_hash, "sum": candidate["Sum"],
                        "goModSum": candidate["GoModSum"], "treeSha256": tree_digest(pristine)}
    meta["version"] = new
    meta["vendoredTreeSha256"] = tree_digest(merged)
    remaining = []
    for entry, (label, data) in zip(meta["patches"], results, strict=True):
        patch = directory / label
        if data:
            patch.write_bytes(data)
            remaining.append(dict(entry, sha256=sha256(data)))
        else:
            patch.unlink()
    meta["patches"] = remaining
    (root / PROVENANCE).write_text(json.dumps(meta, indent=2) + "\n")
    docker = root / "Dockerfile"
    original_add = f'ADD --checksum=sha256:{old_upstream["sha256"]} {old_upstream["url"]} '
    if docker.read_text().count(original_add) != 1:
        raise ValueError("Dockerfile upstream pin does not match provenance")
    docker.write_text(docker.read_text().replace(original_add, f'ADD --checksum=sha256:{archive_hash} {meta["upstream"]["url"]} '))
    shutil.rmtree(source)
    shutil.copytree(merged, source)
    subprocess.run(["go", "mod", "edit", "-require=" + MODULE + "@" + new], cwd=root / NATIVE, check=True)
    subprocess.run(["go", "mod", "tidy"], cwd=root / NATIVE, check=True,
                   env=dict(os.environ, GOWORK="off", GOTOOLCHAIN="local", GOMODCACHE=str(cache),
                            GOFLAGS="-modcacherw", GOPROXY="https://proxy.golang.org", GOSUMDB="sum.golang.org"))
    verify(candidate["Zip"])
    return proofs


def prepare(root, name, status=None):
    status = status or discover(root, name)
    print(json.dumps(status), flush=True)
    if not status["candidate"]:
        return set()
    with tempfile.TemporaryDirectory(prefix="transport-release-") as tmp:
        change = prepare_go if name == "whatsmeow" else prepare_npm
        args = [] if name == "whatsmeow" else [name]
        return change(root, Path(tmp), *args, status["current"], status["candidate"])
