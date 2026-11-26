#!/usr/bin/env python3
"""Weekly WABP transport updates. Safe to rerun after an interrupted promotion."""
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
from promotion import activate, promote
from qualification import command, live_images, qualification, remote
from releases import discover, NPM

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


@contextmanager
def checkout(repo, rev):
    with tempfile.TemporaryDirectory(prefix="wabp-transport-work-") as scratch:
        work = Path(scratch) / "source"
        subprocess.run(["git", "worktree", "add", "--quiet", "--detach", str(work), rev], cwd=repo, check=True)
        try:
            yield work
        finally:
            subprocess.run(["git", "worktree", "remove", "--force", str(work)], cwd=repo, check=True)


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
                body.write_text(("Repairs a reported WhatsApp Web compatibility failure. " if repair else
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
        if state != "rolled-back" or upstream(repo) != rev:
            raise
        with checkout(repo, rev) as work:
            subprocess.run(["git", "revert", "--no-edit", rev], cwd=work, check=True)
            subprocess.run(["git", "push", "origin", "HEAD:refs/heads/main"], cwd=work, check=True)
        save(STATE / ("rolled-back-" + rev + ".json"), record)
        clear_pending(repo, rev)
        return "rolled-back"
    clear_pending(repo, rev)
    branch_ref = "refs/heads/" + branch
    if command(["git", "ls-remote", "origin", branch_ref], cwd=repo).split()[:1] == [rev]:
        subprocess.run(["git", "push", "--force-with-lease=" + branch_ref + ":" + rev, "origin", ":" + branch_ref],
                       cwd=repo, check=True)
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
        if canary:
            record["compatibilityCanary"] = True
        subprocess.run(["git", "update-ref", PIN, rev], cwd=repo, check=True)
        save(PENDING, record)
    return dict(result, status=resume(repo, record), revision=rev, pristineUpstreamChecks=sorted(proofs))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.home() / "whatsapp-bot-platform")
    parser.add_argument("--check", action="store_true", help="only report upstream release availability")
    args = parser.parse_args()
    repo = args.repo.resolve()
    if args.check:
        with checkout(repo, upstream(repo)) as work:
            for name in (*NPM, "whatsmeow"):
                print(json.dumps(discover(work, name)), flush=True)
        return
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (STATE / "run.lock").open("a") as lock:
        # A live repair can overlap the weekly timer. Finish this week's check once it releases the lock.
        fcntl.flock(lock, fcntl.LOCK_EX)
        if PENDING.exists():
            resume(repo, json.loads(PENDING.read_bytes()))
        outcomes = []
        for name in (*NPM, "whatsmeow"):
            try:
                outcome = apply_candidate(repo, name, canary=True)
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
        save(STATE / "last-run.json", {"checkedAt": datetime.now(timezone.utc).isoformat(),
                                      "providers": outcomes, "stack": stack})
        if stack["status"] != "healthy" or any(r["status"] == "error" for r in outcomes):
            sys.exit(1)


if __name__ == "__main__":
    main()
