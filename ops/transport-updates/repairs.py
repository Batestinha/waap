#!/usr/bin/env python3
"""Select and qualify WABP repairs for confirmed WhatsApp Web compatibility failures."""
import argparse
import fcntl
import hashlib
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys
import time

sys.dont_write_bytecode = True
from qualification import HERE, HOST, command, live_images, qualification, remote
from releases import discover
from run import apply_candidate, checkout, PENDING, PIN, resume, save, STATE, upstream
from runtime import MANIFEST


VIEWER = {"viewer contracts", "compact layout", "touch", "files and clipboard", "workspace", "Back navigation", "keyboard"}
SUITES = {"private probes": "private-probes", "WhatsApp transport adapters": "transport-adapters",
          "Baileys patches": "baileys", "whatsapp-web.js patches": "whatsapp-web-js",
          "whatsmeow native contracts": "whatsmeow"}
PROVIDERS = {"private-probes": ("whatsapp-web.js",), "whatsapp-web-js": ("whatsapp-web.js",),
             "baileys": ("baileys",), "whatsmeow": ("whatsmeow",),
             "transport-adapters": ("baileys", "whatsapp-web.js", "whatsmeow")}
TRANSPORT = "src/platform/transport/"
CONSOLE = "src/platform/operatorConsole/"


def components(report):
    result = set()
    for issue in report["issues"]:
        suite = issue.removeprefix("suite:")
        if issue.startswith("suite:"):
            if suite in VIEWER:
                result.add("web-viewer")
            elif suite in SUITES:
                result.add(SUITES[suite])
    for account in report["accounts"]:
        if "viewport" in account["issues"]:
            result.add("web-viewer")
        if any(i.startswith("probe:") for i in account["issues"]):
            result.add("private-probes")
    return sorted(result)


def allowed(component, name):
    if any(s in name for s in ("..", "\n", "\t", "\\")) or re.search(r"(?:_test\.go|\.test\.[^/]+|/testdata/)", name):
        return False
    if component == "web-viewer":
        return bool(re.fullmatch(CONSOLE + r"whatsappWeb(?:Compact|Keyboard|Mouse|Files|Clipboard|Viewport|Stream|SessionService)\.ts", name)
                    or re.fullmatch(CONSOLE + r"client/src/pages/whatsappWeb/[\w/-]+\.(?:ts|tsx|css)", name))
    if component == "private-probes":
        return name == TRANSPORT + "privateProbes/index.ts"
    if component == "transport-adapters":
        return bool(re.fullmatch(TRANSPORT + r"[a-zA-Z0-9]+\.ts", name))
    if component == "whatsmeow":
        return (name == "ops/vendor/whatsmeow/provenance.json" or
                bool(re.fullmatch(r"ops/vendor/whatsmeow/patches/[\w.-]+\.patch", name)) or
                bool(re.fullmatch(TRANSPORT + r"whatsmeow/(?:cmd/wabp-whatsmeow-daemon|internal/(?:daemon|rpc|third_party/whatsmeow))/[\w./-]+\.go", name)))
    prefix = {"baileys": "@whiskeysockets+baileys+", "whatsapp-web-js": "whatsapp-web.js+"}.get(component)
    return bool(prefix and re.fullmatch(r"patches/" + re.escape(prefix) + r"[\w.+-]+\.patch", name))


def changed_files(repo, old, new):
    output = command(["git", "diff", "--no-renames", "--name-only", old, new], cwd=repo)
    return output.splitlines()


def source_repair(repo, base, component, previous):
    branch = "refs/heads/compatibility-repair/" + component
    rows = command(["git", "ls-remote", "--heads", "origin", branch], cwd=repo).split()
    if rows:
        rev = rows[0]
        subprocess.run(["git", "fetch", "-q", "--no-tags", "origin", rev], cwd=repo, check=True)
        if command(["git", "show", "-s", "--format=%P", rev], cwd=repo) == base:
            paths = changed_files(repo, base, rev)
            if not paths or not all(allowed(component, p) for p in paths):
                raise ValueError("designated repair changes paths outside its component")
            for path in paths:
                entries = command(["git", "ls-tree", rev, "--", path], cwd=repo)
                if entries and not entries.startswith("100644 blob "):
                    raise ValueError("repair contains a non-source file")
            return ("source", rev, paths)
    # Revert only a single component change after a passing run of the very same Web builds.
    # The current tests, fixture data, dependencies and release logic stay in the candidate.
    if not previous or previous == base or component not in ("web-viewer", "private-probes", "transport-adapters"):
        return None
    if subprocess.run(["git", "merge-base", "--is-ancestor", previous, base], cwd=repo).returncode:
        return None
    paths = [p for p in changed_files(repo, previous, base) if allowed(component, p)]
    if not paths:
        return None
    commits = command(["git", "rev-list", "--no-merges", previous + ".." + base, "--", *paths], cwd=repo).splitlines()
    if len(commits) != 1:
        return None
    touched = changed_files(repo, commits[0] + "^", commits[0])
    if not all(allowed(component, p) or p.startswith(("tests/", "docs/")) or p.endswith(".md") for p in touched):
        return None
    return ("restore", previous, paths)


def fingerprint(report, component, candidate):
    evidence = [report["image"], report["build"], component, candidate,
                sorted(report["issues"]), sorted((a["id"], a["viewport"], a["probes"], sorted(a["issues"]))
                                                 for a in report["accounts"])]
    return hashlib.sha256(json.dumps(evidence).encode()).hexdigest()


def snapshot():
    with (HERE / "monitor_health.py").open("rb") as code:
        return json.loads(subprocess.check_output(["ssh", "-o", "BatchMode=yes", HOST,
                           "sudo -n env PYTHONDONTWRITEBYTECODE=1 timeout 30 python3 -"], stdin=code))


def build_signature(report):
    versions = {report["build"]} | {a[k] for a in report["accounts"] for k in ("viewport", "probes")}
    return ",".join(sorted(v for v in versions if v))


def qualify_source(repo, base, component, fix, still_needed):
    kind, commit, paths = fix
    with checkout(repo, commit if kind == "source" else base) as work:
        if kind == "restore":
            subprocess.run(["git", "restore", "--source", commit, "--staged", "--worktree", "--", *paths], cwd=work, check=True)
            subprocess.run(["git", "commit", "-m", "Restore verified WhatsApp compatibility for " + component], cwd=work, check=True)
        rev = command(["git", "rev-parse", "HEAD"], cwd=work)
        with qualification(work, base, "whatsmeow" if component == "whatsmeow" else "first-party") as (bases, publish):
            if upstream(repo) != base or live_images() != bases:
                raise RuntimeError("source or deployment changed during repair qualification")
            if not still_needed():
                return "superseded"
            images = publish()
        record = {"kind": "web-compatibility", "component": component, "revision": rev, "base": base,
                  "images": images, "baseImages": bases}
        if (work / MANIFEST).is_file():
            record["runtimeManifestSha256"] = hashlib.sha256((work / MANIFEST).read_bytes()).hexdigest()
        subprocess.run(["git", "update-ref", PIN, rev], cwd=repo, check=True)
        save(PENDING, record)
    return resume(repo, record)


def inspect_report(repo, report, state, dry):
    now = time.time()
    if (not report or report.get("busy") or not report.get("build") or not 0 <= now * 1000 - report["at"] <= 3 * 3600_000
            or report["image"] != live_images()["console"]):
        return {"status": "waiting for a current monitor report"}
    affected = components(report)
    signature = build_signature(report)
    if not affected:
        if (not report["issues"] and report.get("offlineAt") and report["build"] in report["tested"] and
                any(a["fixture"] for a in report["accounts"]) and not any(a["issues"] for a in report["accounts"])):
            known = state.setdefault("passing", {})
            if known.get(signature, {}).get("image") != report["image"]:
                rev = remote(shlex.join(["sudo", "-n", "docker", "image", "inspect", "-f",
                             '{{index .Config.Labels "org.opencontainers.image.revision"}}', report["image"]]))
                if re.fullmatch("[a-f0-9]{40}", rev):
                    known[signature] = {"image": report["image"], "revision": rev}
                    state["passing"] = dict(list(known.items())[-12:])
            return {"status": "healthy", "webBuild": report["build"]}
        return {"status": "waiting for complete coverage", "webBuild": report["build"]}
    if dry:
        return {"status": "detected", "components": affected, "webBuild": report["build"]}
    base = upstream(repo)
    tree = command(["git", "rev-parse", base + "^{tree}"], cwd=repo)
    prior = state.get("passing", {}).get(signature, {}).get("revision")
    attempts = state.setdefault("attempts", {})
    for component in affected:
        fix = source_repair(repo, base, component, prior)
        providers = {} if fix else {name: None for name in PROVIDERS.get(component, ())}
        if providers:
            with checkout(repo, base) as work:
                providers = {name: discover(work, name)["candidate"] for name in providers}
        choices = [(None, fix[1])] if fix else [(n, v) for n, v in providers.items() if v]
        for name, version in choices:
            key = fingerprint(report, component, [tree, name, version])
            last = attempts.get(key, {})
            if last.get("status") in ("held", "rolled-back") or now - last.get("at", 0) < 24 * 3600:
                continue
            attempts[key] = {"at": now, "status": "qualifying"}
            state["attempts"] = dict(sorted(attempts.items(), key=lambda kv: kv[1]["at"])[-64:])
            save(STATE / "compatibility.json", state)
            def still_needed():
                current = snapshot()
                return (current.get("image") == report["image"] and not current.get("busy") and build_signature(current) == signature
                        and component in components(current) and time.time() * 1000 - current["at"] <= 3 * 3600_000)
            status = (apply_candidate(repo, name, canary=True, still_needed=still_needed).get("status", "held") if name else
                      qualify_source(repo, base, component, fix, still_needed))
            state["attempts"][key]["status"] = status
            return {"status": status, "component": component}
    return {"status": "awaiting a qualified repair", "components": affected, "webBuild": report["build"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.home() / "whatsapp-bot-platform")
    parser.add_argument("--check", action="store_true", help="report current incident classes without applying a repair")
    args = parser.parse_args()
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (STATE / "run.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("WABP release controller is already running")
            return
        repo = args.repo.resolve()
        if PENDING.exists() and not args.check:
            resume(repo, json.loads(PENDING.read_bytes()))
            return
        path = STATE / "compatibility.json"
        state = json.loads(path.read_bytes()) if path.exists() else {}
        outcome = inspect_report(repo, snapshot(), state, args.check)
        print(json.dumps(outcome), flush=True)
        if not args.check:
            state["lastRun"] = dict(outcome, checkedAt=int(time.time()))
            save(path, state)


if __name__ == "__main__":
    main()
