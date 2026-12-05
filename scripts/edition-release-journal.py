"""Materialize bounded first-parent release evidence from the exact qualified checkout.

The runtime can read the result in a private installation without repository credentials.
"""
import argparse
import json
from pathlib import Path
import re
import subprocess


def git(checkout, *args):
    return subprocess.check_output(["git", "-C", str(checkout), *args], text=True)


def journal(checkout, revision, component, version, repository, release_notes=False):
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
        raise ValueError("Invalid GitHub repository")
    commit = git(checkout, "rev-parse", "--verify", revision + "^{commit}").strip()
    if not re.fullmatch(r"[a-f0-9]{40}", commit):
        raise ValueError("Expected an immutable source commit")
    # Keep commit messages, merged PR subjects, release tags and member documentation.
    # No source-code patches, issue discussion or author addresses enter the journal.
    entries = []
    for line in git(checkout, "log", "--first-parent", "-96" if component == "WABP" else "-36", "--format=%H%x09%cI%x09%s", commit).splitlines():
        sha, date, title = line.split("\t", 2)
        notes = title.strip()[:360]
        if title.startswith("Merge pull request #"):
            body = git(checkout, "show", "-s", "--format=%b", sha).strip()
            if body:
                notes += "\n" + body.splitlines()[0][:300]
        entries.append({"revision": sha, "at": date, "notes": notes})
    if entries:
        docs = git(checkout, "show", "--format=", "--first-parent", "--unified=0", commit, "--", "README.md", "CHANGELOG.md")
        changes = [line[1:].strip() for line in docs.splitlines() if line.startswith("+") and not line.startswith("+++")]
        if changes:
            entries[0]["notes"] += "\n" + "\n".join(changes)[:850]
        if release_notes and version:
            response = subprocess.run(["gh", "release", "view", "v" + version, "--repo", repository, "--json", "body"],
                                      capture_output=True, text=True, timeout=15)
            if response.returncode == 0:
                body = json.loads(response.stdout).get("body", "").split("## Assets")[0].strip()
                if body:
                    entries[0]["notes"] += "\n" + body[:1300]
    return {"component": component, "version": version, "repository": repository, "revision": commit, "entries": entries}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, default=Path.cwd())
    parser.add_argument("--revision", default="HEAD")
    parser.add_argument("--component", default="WABP")
    parser.add_argument("--version", default="")
    parser.add_argument("--repository", default="Batestinha/wabp")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--release-notes", action="store_true", help="Include the private release notes when gh is authorized")
    args = parser.parse_args()
    result = journal(args.checkout, args.revision, args.component, args.version, args.repository, args.release_notes)
    args.output.parent.mkdir(exist_ok=True, parents=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()

