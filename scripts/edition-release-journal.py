"""Materialize bounded first-parent release evidence from the exact qualified checkout.

The runtime can read the result in a private installation without repository credentials.

Since 12-08 the journal covers a span of time rather than a count of commits, says how far back it reaches
(`coversSince`: every first-parent commit after it is listed; null when the whole history is), and keeps each commit's
description: squash merges carry what changed for people there, and Bot News drafts editions from it.
"""
import argparse
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import subprocess

TRAILER = re.compile(r"^(co-authored-by|signed-off-by|reviewed-by|helped-by|change-id):", re.IGNORECASE)
PLUMBING = re.compile(r"^(built by https?://|archive sha-256:)", re.IGNORECASE)
MAX_NOTES = 4500  # the runtime's limit for one entry


def git(checkout, *args):
    return subprocess.check_output(["git", "-C", str(checkout), *args], text=True)


def describe(title, body, body_chars):
    """The subject, then the description without trailers or build plumbing, within body_chars."""
    lines = [line.rstrip() for line in body.splitlines() if not TRAILER.match(line.strip()) and not PLUMBING.match(line.strip())]
    text = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
    if title.startswith("Merge pull request #") and text:
        # The branch name says nothing; the pull request's title is the description's first line.
        first, _, rest = text.partition("\n")
        title, text = title.split(" from ", 1)[0] + ": " + first.strip(), rest.strip()
    if len(text) > body_chars:
        cut = text[:body_chars]
        text = cut[:cut.rfind(" ")].rstrip() + "…" if " " in cut else cut + "…"
    return (title.strip()[:360] + ("\n" + text if text else ""))[:MAX_NOTES]


def history(checkout, commit, days, max_entries):
    """First-parent commits newer than `days` before the commit, and the date before which none is missing."""
    head_at = datetime.fromisoformat(git(checkout, "show", "-s", "--format=%cI", commit).strip())
    cutoff = head_at.astimezone(timezone.utc) - timedelta(days=days)
    raw = git(checkout, "log", "--first-parent", "--since=" + cutoff.isoformat(), "-" + str(max_entries + 1),
              "--format=%H%x1f%cI%x1f%P%x1f%s%x1f%b%x1e", commit)
    rows = [row.strip("\n").split("\x1f", 4) for row in raw.split("\x1e") if row.strip()]
    if not rows:
        # Nothing in the span: the head alone, so the journal names the revision it is for.
        raw = git(checkout, "log", "-1", "--format=%H%x1f%cI%x1f%P%x1f%s%x1f%b%x1e", commit)
        rows = [row.strip("\n").split("\x1f", 4) for row in raw.split("\x1e") if row.strip()]
        return rows, cutoff.isoformat().replace("+00:00", "Z")
    covers = cutoff.isoformat().replace("+00:00", "Z")
    if len(rows) > max_entries:
        rows = rows[:max_entries]
        covers = rows[-1][1]
    if rows and not rows[-1][2].strip() and len(rows) < max_entries:
        # A commit without parents: the repository's first commit (the whole history is listed), or where a shallow
        # clone stops (git lists those in its shallow file; nothing before them can be read, so only what follows is covered).
        covers = rows[-1][1] if rows[-1][0] in shallow_boundaries(checkout) else None
    return rows, covers


def shallow_boundaries(checkout):
    path = Path(git(checkout, "rev-parse", "--git-path", "shallow").strip())
    path = path if path.is_absolute() else Path(checkout) / path
    return set(path.read_text().split()) if path.exists() else set()


def journal(checkout, revision, component, version, repository, release_notes=False, days=120, max_entries=3000, body_chars=None):
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
        raise ValueError("Invalid GitHub repository")
    commit = git(checkout, "rev-parse", "--verify", revision + "^{commit}").strip()
    if not re.fullmatch(r"[a-f0-9]{40}", commit):
        raise ValueError("Expected an immutable source commit")
    body_chars = body_chars if body_chars is not None else (480 if component == "WABP" else 1500)
    # Keep commit messages, merged PR subjects, release tags and member documentation.
    # No source-code patches, issue discussion or author addresses enter the journal.
    rows, covers = history(checkout, commit, days, max_entries)
    entries = [{"revision": sha, "at": date, "notes": describe(title, body, body_chars)} for sha, date, _, title, body in rows]
    if entries:
        docs = git(checkout, "show", "--format=", "--first-parent", "--unified=0", commit, "--", "README.md", "CHANGELOG.md")
        changes = [line[1:].strip() for line in docs.splitlines() if line.startswith("+") and not line.startswith("+++")]
        if changes:
            entries[0]["notes"] = (entries[0]["notes"] + "\n" + "\n".join(changes)[:850])[:MAX_NOTES]
        if release_notes and version:
            response = subprocess.run(["gh", "release", "view", "v" + version, "--repo", repository, "--json", "body"],
                                      capture_output=True, text=True, timeout=15)
            if response.returncode == 0:
                body = json.loads(response.stdout).get("body", "").split("## Assets")[0]
                body = "\n".join(line for line in body.splitlines() if not PLUMBING.match(line.strip())).strip()
                if body:
                    entries[0]["notes"] = (entries[0]["notes"] + "\n" + body[:1300])[:MAX_NOTES]
    return {"component": component, "version": version, "repository": repository, "revision": commit,
            "coversSince": covers, "entries": entries}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, default=Path.cwd())
    parser.add_argument("--revision", default="HEAD")
    parser.add_argument("--component", default="WABP")
    parser.add_argument("--version", default="")
    parser.add_argument("--repository", default="Batestinha/wabp")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--days", type=int, default=120, help="How far back before the revision the journal reaches")
    parser.add_argument("--max-entries", type=int, default=3000)
    parser.add_argument("--body-chars", type=int, help="Description kept per commit (default 480 for WABP, 1500 for plugins)")
    parser.add_argument("--release-notes", action="store_true", help="Include the private release notes when gh is authorized")
    args = parser.parse_args()
    result = journal(args.checkout, args.revision, args.component, args.version, args.repository, args.release_notes,
                     args.days, args.max_entries, args.body_chars)
    args.output.parent.mkdir(exist_ok=True, parents=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"{args.output}: {len(result['entries'])} entries, covers since {result['coversSince'] or 'the first commit'}, "
          f"{args.output.stat().st_size} bytes")


if __name__ == "__main__":
    main()
