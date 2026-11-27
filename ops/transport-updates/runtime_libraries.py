"""Use the application's own package managers and lockfiles in a disposable candidate checkout."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from releases import MODULE, NATIVE, NPM, read_json

SEMVER = re.compile(r"v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:\+incompatible)?$")
PSEUDO = re.compile(r"v\d+\.\d+\.\d+-(?:[0-9A-Za-z.-]+\.)?(\d{14})-[0-9a-f]{12}(?:\+incompatible)?$")


def eligible_go_update(old, new):
    if not new or old == new:
        return False
    if SEMVER.fullmatch(new):
        return True
    before, after = PSEUDO.fullmatch(old), PSEUDO.fullmatch(new)
    return bool(before and after and after[1] > before[1])


def resolver(args, cwd, env):
    result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True, timeout=600)
    if result.returncode:
        raise ValueError("dependency resolver failed: " + (result.stderr or result.stdout)[-1200:].strip())
    return result.stdout


def npm_plan(work, cache):
    manifest = read_json(work / "package.json")
    lockfile = work / "package-lock.json"
    before = read_json(lockfile)
    direct = {**manifest.get("dependencies", {}), **manifest.get("devDependencies", {})}
    targets = [n for n, spec in direct.items() if n not in NPM.values() and not spec.startswith(("file:", "workspace:"))]
    if not targets:
        return []
    env = dict(os.environ, npm_config_cache=str(cache), npm_config_maxsockets="4", npm_config_fetch_retries="1",
               npm_config_registry="https://registry.npmjs.org/")
    exact_changed = False
    for name in sorted(targets):
        pinned = direct[name]
        if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", pinned):
            continue
        info = json.loads(resolver(["npm", "view", name + "@~" + pinned, "version", "deprecated", "--json"], work, env))
        rows = info if isinstance(info, list) else [info]
        rows = [{"version": row} if isinstance(row, str) else row for row in rows]
        versions = [row["version"] for row in rows if isinstance(row, dict) and not row.get("deprecated")
                    and re.fullmatch(re.escape(pinned.rsplit(".", 1)[0]) + r"\.[0-9]+", row.get("version", ""))]
        newest = max([pinned, *versions], key=lambda v: int(v.rsplit(".", 1)[1]))
        if newest != pinned:
            group = "dependencies" if name in manifest.get("dependencies", {}) else "devDependencies"
            manifest[group][name] = newest
            exact_changed = True
    if exact_changed:
        (work / "package.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    resolver(["npm", "update", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error",
              "--", *sorted(targets)], work, env)
    after = read_json(lockfile)
    expected_root = dict(before["packages"][""])
    for key in ("dependencies", "devDependencies"):
        if key in manifest:
            expected_root[key] = manifest[key]
    if manifest != read_json(work / "package.json") or expected_root != after["packages"][""]:
        raise ValueError("npm changed the declared dependency policy")
    changes = []
    for path in sorted(set(before["packages"]) | set(after["packages"])):
        old, new = (lock["packages"].get(path, {}) for lock in (before, after))
        if not path or old == new:
            continue
        if path in {"node_modules/" + n for n, v in direct.items() if n in NPM.values() or v.startswith(("file:", "workspace:"))}:
            raise ValueError("general npm resolution touched a maintained transport or vendored dependency")
        if new and (not new.get("resolved", "").startswith("https://registry.npmjs.org/") or
                    not re.fullmatch(r"sha512-[A-Za-z0-9+/]+={0,2}", new.get("integrity", ""))):
            raise ValueError("unverified npm source for " + path)
        if old.get("version") != new.get("version"):
            changes.append({"path": path, "from": old.get("version"), "to": new.get("version")})
    return changes


def json_stream(data):
    reader = json.JSONDecoder()
    while data.strip():
        item, length = reader.raw_decode(data.lstrip())
        yield item
        data = data.lstrip()[length:]


def go_plan(work, cache):
    directory = work / NATIVE
    cache.mkdir()
    env = dict(os.environ, GOWORK="off", GOTOOLCHAIN="local", GOMODCACHE=str(cache / "mod"),
               GOCACHE=str(cache / "build"), GOFLAGS="-modcacherw -p=2", GOMAXPROCS="2",
               GOPROXY="https://proxy.golang.org", GOSUMDB="sum.golang.org")
    mod = lambda: json.loads(resolver(["go", "mod", "edit", "-json"], directory, env))
    before = mod()
    direct = {r["Path"]: r["Version"] for r in before["Require"]}
    # Inspect all declared requirements, including indirect runtime libraries. The
    # maintained whatsmeow replacement and its upstream receipt have a separate lane.
    targets = {}
    for row in json_stream(resolver(["go", "list", "-m", "-u", "-json", *sorted(direct)], directory, env)):
        old, new = row.get("Version", ""), row.get("Update", {}).get("Version", "")
        if row["Path"] != MODULE and not row.get("Replace") and eligible_go_update(old, new):
            targets[row["Path"]] = new
    if targets:
        resolver(["go", "get", *[p+"@"+v for p, v in sorted(targets.items())]], directory, env)
        resolver(["go", "mod", "tidy"], directory, env)
        resolver(["go", "mod", "verify"], directory, env)
    after = mod()
    if any(before.get(k) != after.get(k) for k in ("Module", "Replace", "Exclude", "Retract", "Go", "Toolchain")):
        raise ValueError("Go library update changes the module, local replacement or toolchain policy")
    actual = {r["Path"]: r["Version"] for r in after["Require"]}
    if actual.get(MODULE) != direct.get(MODULE) or any(actual.get(p) != v for p, v in targets.items()):
        raise ValueError("Go graph did not retain its qualified module versions")
    return [{"path": p, "from": direct.get(p), "to": actual.get(p)} for p in sorted(set(direct) | set(actual))
            if direct.get(p) != actual.get(p)]


def library_plan(work, name):
    npm = name in ("npm", "plugin-sdk")
    if name == "plugin-sdk":
        work = work / "packages/plugin-sdk"
    paths = [work / p for p in (("package.json", "package-lock.json") if npm else (NATIVE/"go.mod", NATIVE/"go.sum"))]
    original = {p: p.read_bytes() for p in paths}
    with tempfile.TemporaryDirectory(prefix="wabp-runtime-" + name + "-") as temp:
        try:
            changes = (npm_plan if npm else go_plan)(work, Path(temp) / "cache")
            if not changes:
                for p, contents in original.items():
                    if p.read_bytes() != contents:
                        p.write_bytes(contents)
        except BaseException:
            for p, contents in original.items():
                if p.read_bytes() != contents:
                    p.write_bytes(contents)
            raise
    return changes


def source_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()
