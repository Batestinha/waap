#!/usr/bin/env python3
"""Discover, qualify and release the transports and runtime dependencies used by WABP."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
from candidate import PatchConflict, prepare
from promotion import activate, promote, read_monitor
from qualification import command, live_images, qualification, remote
from releases import discover, NPM
from runtime import plan as runtime_plan, refresh_transport_inventory, MANIFEST, SOURCE_INPUTS

REPO = "Batestinha/wabp"
STATE = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "wabp-transport-updates"
PENDING = STATE / "pending.json"
PIN = "refs/wabp-transport-updates/pending"


def save(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as f:
        temp = Path(f.name)
        try:
            json.dump(data, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def upstream(repo):
    value = command(["git", "ls-remote", "--exit-code", "origin", "refs/heads/main"], cwd=repo).split()[0]
    subprocess.run(["git", "fetch", "--no-tags", "--quiet", "origin", value], cwd=repo, check=True)
    return value


def delete_promotion_branch(repo, branch, rev):
    ref = "refs/heads/" + branch
    if command(["git", "ls-remote", "origin", ref], cwd=repo).split()[:1] == [rev]:
        subprocess.run(["git", "push", "--force-with-lease=" + ref + ":" + rev, "origin", ":" + ref],
                       cwd=repo, check=True)


@contextmanager
def checkout(repo, rev):
    with tempfile.TemporaryDirectory(prefix="wabp-transport-work-") as scratch:
        work = Path(scratch) / "source"
        subprocess.run(["git", "worktree", "add", "--quiet", "--detach", str(work), rev], cwd=repo, check=True)
        try:
            yield work
        finally:
            subprocess.run(["git", "worktree", "remove", "--force", str(work)], cwd=repo, check=True)


def restore_candidate_source(repo, rev, base):
    head = upstream(repo)
    # The canary can outlive an unrelated merge, or the source revert can finish
    # just before the operator restarts. Preserve everything outside this change.
    subprocess.run(["git", "merge-base", "--is-ancestor", rev, head], cwd=repo, check=True)
    names = subprocess.check_output(["git", "diff", "--no-renames", "--name-only", "-z", base, rev],
                                    cwd=repo).split(b"\0")
    paths = [os.fsdecode(p) for p in names if p]
    delta = subprocess.run(["git", "--literal-pathspecs", "diff", "--quiet", base, head, "--", *paths], cwd=repo)
    if delta.returncode == 0:
        return
    if delta.returncode != 1:
        delta.check_returncode()
    with checkout(repo, head) as work:
        subprocess.run(["git", "revert", "--no-edit", rev], cwd=work, check=True)
        subprocess.run(["git", "push", "origin", "HEAD:refs/heads/main"], cwd=work, check=True)


def resume(repo, record):
    rev, base = record["revision"], record["base"]
    head = upstream(repo)
    branch = "automation/transport-" + rev[:12]
    if head == base:
        if live_images() != record["baseImages"]:
            save(STATE / ("superseded-" + rev + ".json"), dict(record, reason="live images changed"))
            clear_pending(repo, rev)
            print("Live images changed before source promotion. Rechecking the new base.", flush=True)
            return "superseded"
        subprocess.run(["git", "push", "origin", rev + ":refs/heads/" + branch], cwd=repo, check=True)
        pr = command(["gh", "pr", "list", "-R", REPO, "--head", branch, "--json", "url", "--jq", ".[0].url // empty"])
        if not pr:
            with tempfile.TemporaryDirectory(prefix="wabp-transport-pr-") as tmp:
                body = Path(tmp) / "body"
                repair = record.get("kind") == "web-compatibility"
                runtime = record.get("kind") == "runtime-dependencies"
                body.write_text(("Rebuilds the WABP application and console from the pinned runtime inventory. "
                                 if runtime else "Repairs a reported WhatsApp Web compatibility failure. " if repair else
                                 "Updates the pinned upstream transport. ") +
                                "The source typecheck and installed regression suites passed on the guarded builder.\n")
                pr = command(["gh", "pr", "create", "-R", REPO, "--base", "main", "--head", branch,
                              "--title", ("Repair WhatsApp Web compatibility · " + record["component"]) if repair else
                              f"Update {record['package']} to {record['version']}", "--body-file", str(body)])
        print(pr, flush=True)
        # A concurrent change makes this ordinary fast-forward push fail. Qualification
        # never enables repository-wide automerge or overrides branch protection.
        subprocess.run(["git", "push", "origin", rev + ":refs/heads/main"], cwd=repo, check=True)
    elif subprocess.run(["git", "merge-base", "--is-ancestor", rev, head], cwd=repo).returncode:
        save(STATE / ("superseded-" + rev + ".json"), dict(record, replacedBy=head))
        clear_pending(repo, rev)
        print("Main advanced before this candidate merged. Rechecking the new base.", flush=True)
        return "superseded"
    try:
        with checkout(repo, rev) as work:
            promote(work, record)
    except subprocess.CalledProcessError:
        if not (record.get("compatibilityCanary") or record.get("kind") == "web-compatibility"):
            raise
        journal = "/var/lib/topomare/release-candidate/wabp-transport-" + rev[:12] + "/deployment.json"
        state = remote("sudo -n python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))[\"status\"])' " + journal)
        if state != "rolled-back":
            raise
        restore_candidate_source(repo, rev, base)
        if record.get("kind") == "runtime-dependencies":
            receipt = json.loads(remote("sudo -n cat " + journal))
            failure = receipt.get("compatibilityFailure", {})
            record = dict(record, rejectedWebBuild=failure.get("webBuild") or receipt.get("compatibilityBefore", {}).get("build"),
                          qualificationFailure=failure)
        save(STATE / ("rolled-back-" + rev + ".json"), record)
        clear_pending(repo, rev)
        delete_promotion_branch(repo, branch, rev)
        return "rolled-back"
    clear_pending(repo, rev)
    delete_promotion_branch(repo, branch, rev)
    return "deployed"


def clear_pending(repo, rev):
    subprocess.run(["git", "update-ref", "-d", PIN, rev], cwd=repo, check=True)
    PENDING.unlink(missing_ok=True)


def apply_candidate(repo, name, canary=False, still_needed=None):
    base = upstream(repo)
    with checkout(repo, base) as work:
        result = discover(work, name)
        if not result["candidate"]:
            return result
        try:
            proofs = prepare(work, name, result)
        except PatchConflict as exc:
            return dict(result, status="held", reason=str(exc))
        inventory = refresh_transport_inventory(work)
        subprocess.run(["git", "add", "-A"], cwd=work, check=True)
        subprocess.run(["git", "commit", "-m", f"Update {name} to upstream {result['candidate']}"], cwd=work, check=True)
        rev = command(["git", "rev-parse", "HEAD"], cwd=work)
        with qualification(work, base, name, proofs) as (bases, publish):
            if upstream(repo) != base or live_images() != bases:
                raise RuntimeError("source or deployment changed during qualification; retry on the new base")
            if still_needed and not still_needed():
                return dict(result, status="superseded")
            images = publish()
        record = {"revision": rev, "base": base, "baseImages": bases, "images": images,
                  "package": NPM.get(name, name), "version": result["candidate"],
                  "pristineUpstreamChecks": sorted(proofs)}
        if inventory:
            record["runtimeManifestSha256"] = inventory
        if canary or inventory:
            record["compatibilityCanary"] = True
        subprocess.run(["git", "update-ref", PIN, rev], cwd=repo, check=True)
        save(PENDING, record)
    return dict(result, status=resume(repo, record), revision=rev, pristineUpstreamChecks=sorted(proofs))


def held_runtime(repo, base, result, remember=False):
    inputs = ["Dockerfile", ".dockerignore", *map(str, SOURCE_INPUTS), "patches", "vendor", "ops/vendor",
              "ops/dependencies/runtime-verify.cjs", "src/platform/webCompatibility", "src/platform/transport",
              "src/platform/operatorConsole/whatsapp*", "src/platform/operatorConsole/client/src/pages/whatsappWeb",
              "src/platform/operatorConsole/accountRuntimeService.ts", ":(icase,glob)src/runtime/accountRuntime/*probe*",
              "scripts/*whatsapp*", "tests/wa", ":(icase,glob)tests/**/*whatsapp*",
              "ops/dependencies/*-regression.test.mjs"]
    selection = result.get("selectionSha256")
    for path in STATE.glob("rolled-back-*.json"):
        record = json.loads(path.read_bytes())
        if record.get("kind") != "runtime-dependencies":
            continue
        exact = record.get("runtimeManifestSha256") == result["candidate"]
        if not exact and not (selection and selection == record.get("runtimeSelectionSha256")):
            continue
        diff = subprocess.run(["git", "diff", "--quiet", record["base"], base, "--", *inputs], cwd=repo)
        if diff.returncode == 1:
            continue
        diff.check_returncode()
        # These two entry points also implement unrelated assistant and plugin
        # commands. A change to the actual browser or probe wiring releases the hold.
        wiring = subprocess.run(["git", "diff", "--quiet", "-G",
                                 "([pP]rivate[Pp]robe|[wW]eb[Cc]ompatibility|[wW]hats[Aa]pp[Ww]eb|[bB]rowser|[pP]uppeteer)",
                                 record["base"], base, "--", "src/platform/operatorConsole/operationsService.ts",
                                 "src/runtime/accountRuntime/main.ts"], cwd=repo)
        if wiring.returncode == 1:
            continue
        wiring.check_returncode()
        rejected = record.get("rejectedWebBuild")
        if not rejected:
            journal = "/var/lib/topomare/release-candidate/wabp-transport-" + record["revision"][:12] + "/deployment.json"
            receipt = json.loads(remote("sudo -n cat " + journal))
            rejected = (receipt.get("compatibilityFailure", {}).get("webBuild")
                        or receipt.get("compatibilityBefore", {}).get("build"))
        sample = read_monitor()
        fixtures = [a for a in sample.get("accounts", []) if a["fixture"]]
        failed_builds = {f["viewport"] for f in record.get("qualificationFailure", {}).get("fixtures", []) if f.get("viewport")}
        if not failed_builds and rejected:
            failed_builds.add(rejected)
        # The published WhatsApp version can advance before either fixture loads it.
        if failed_builds and not sample.get("busy") and fixtures and all(
                a.get("viewport") and a["viewport"] not in failed_builds and not a["issues"] for a in fixtures):
            continue
        if remember and exact and selection and not record.get("runtimeSelectionSha256"):
            save(path, dict(record, runtimeSelectionSha256=selection))
        return {"status": "held", "rejectedRevision": record["revision"], "webBuild": rejected,
                "reason": "This runtime inventory failed live qualification with the same WABP and WhatsApp Web inputs.",
                "qualificationFailure": record.get("qualificationFailure", {})}
    return None


def apply_runtime(repo, check_only=False, retry_held=False):
    base = upstream(repo)
    with checkout(repo, base) as work:
        starting = live_images()
        result = runtime_plan(work, starting)
        if result["candidate"] and not retry_held:
            held = held_runtime(repo, base, result, remember=not check_only)
            if held:
                return dict(result, **held)
        if check_only or not result["candidate"]:
            return result
        subprocess.run(["git", "add", "--", "Dockerfile", str(MANIFEST), *map(str, SOURCE_INPUTS)],
                       cwd=work, check=True)
        version = result["candidate"][:12]
        subprocess.run(["git", "commit", "-m", "Refresh WABP runtime dependencies " + version], cwd=work, check=True)
        rev = command(["git", "rev-parse", "HEAD"], cwd=work)
        with qualification(work, base, "runtime-dependencies") as (bases, publish):
            if starting != bases or live_images() != bases or upstream(repo) != base:
                raise RuntimeError("live runtime or main changed during qualification")
            images = publish()
        record = {"kind": "runtime-dependencies", "revision": rev, "base": base, "baseImages": bases,
                  "images": images, "package": "WABP runtime", "version": version,
                  "runtimeManifestSha256": result["candidate"], "runtimeSelectionSha256": result["selectionSha256"],
                  "compatibilityCanary": True}
        subprocess.run(["git", "update-ref", PIN, rev], cwd=repo, check=True)
        save(PENDING, record)
    return dict(result, status=resume(repo, record), revision=rev)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.home() / "whatsapp-bot-platform")
    parser.add_argument("--check", action="store_true", help="only report upstream release availability")
    parser.add_argument("--runtime-only", action="store_true", help="select only the WABP build and runtime dependencies")
    parser.add_argument("--retry-held-runtime", action="store_true", help="requalify a previously rejected inventory after an external repair")
    args = parser.parse_args()
    repo = args.repo.resolve()
    if args.check:
        if not args.runtime_only:
            with checkout(repo, upstream(repo)) as work:
                for name in (*NPM, "whatsmeow"):
                    print(json.dumps(discover(work, name)), flush=True)
        print(json.dumps(apply_runtime(repo, check_only=True, retry_held=args.retry_held_runtime)), flush=True)
        return
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (STATE / "run.lock").open("a") as lock:
        # A live repair can overlap the weekly timer. Finish this week's check once it releases the lock.
        fcntl.flock(lock, fcntl.LOCK_EX)
        if PENDING.exists():
            resume(repo, json.loads(PENDING.read_bytes()))
        outcomes = []
        for name in (("runtime",) if args.runtime_only else (*NPM, "whatsmeow", "runtime")):
            try:
                outcome = apply_runtime(repo, retry_held=args.retry_held_runtime) if name == "runtime" else apply_candidate(repo, name, canary=True)
            except Exception as exc:
                outcome = {"name": name, "status": "error", "reason": str(exc)}
            outcomes.append(outcome)
            print(json.dumps(outcome), flush=True)
            if PENDING.exists():
                break
        try:
            stack = activate({}, "--audit-current")
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            stack = {"status": "error", "reason": f"production release or provider verification failed ({type(exc).__name__})"}
        print(json.dumps(stack), flush=True)
        save(STATE / ("last-runtime-run.json" if args.runtime_only else "last-run.json"), {"checkedAt": datetime.now(timezone.utc).isoformat(),
                                      "providers": outcomes, "stack": stack})
        if stack["status"] != "healthy" or any(r["status"] in ("error", "rolled-back") for r in outcomes):
            sys.exit(1)


if __name__ == "__main__":
    main()
