"""Find forward upgrades from the upstream public package registries."""
from datetime import datetime, timedelta, timezone
import json
import re
import urllib.parse
import urllib.request
from pathlib import Path

NPM = {"baileys": "@whiskeysockets/baileys", "whatsapp-web.js": "whatsapp-web.js"}
MODULE = "go.mau.fi/whatsmeow"
NATIVE = Path("src/platform/transport/whatsmeow")
PROVENANCE = Path("ops/vendor/whatsmeow/provenance.json")
PROXY = "https://proxy.golang.org/" + MODULE
REGISTRY = "https://registry.npmjs.org/"
WHATSMEOW_API = "https://api.github.com/repos/tulir/whatsmeow"
NUMBER = r"(0|[1-9][0-9]*)"
TRIPLE = r"v?" + r"\.".join([NUMBER] * 3)


def read_url(url, limit=16 * 1024 * 1024):
    request = urllib.request.Request(url, headers={"User-Agent": "WABP-transport-maintenance/1"})
    with urllib.request.urlopen(request, timeout=45) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"response exceeds size limit: {url}")
    return data


def read_json(path):
    return json.loads(path.read_bytes())


def stable_after(current, versions):
    """A stable release with the same core version supersedes a release candidate."""
    match = re.fullmatch(TRIPLE + r"(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?", current)
    if not match:
        raise ValueError(f"unrecognized installed version {current!r}")
    installed = tuple(map(int, match.groups()[:3]))
    eligible = []
    for version in versions:
        release = re.fullmatch(TRIPLE + r"(?:\+incompatible)?", version)
        if release:
            core = tuple(map(int, release.groups()))
            if core > installed or (core == installed and match.group(4)):
                eligible.append((core, version))
    return max(eligible, default=(None, None))[1]


def native_release(current, versions):
    tagged = [v for v in versions if re.fullmatch(TRIPLE + r"(?:\+incompatible)?", v)]
    reason = "no newer tagged stable Go module"
    if tagged:
        candidate = stable_after(current, tagged)
        if not candidate:
            return None, reason
        info = json.loads(read_url(f"{PROXY}/@v/{candidate}.info"))
    else:
        cutoff = datetime.now(timezone.utc) - timedelta(days=7)
        query = urllib.parse.urlencode({"sha": "main", "until": cutoff.isoformat(), "per_page": 1})
        commits = json.loads(read_url(WHATSMEOW_API + "/commits?" + query))
        if not commits:
            return None, "no upstream main commit is seven days old"
        commit = commits[0]
        sha = commit["sha"]
        timestamp = datetime.fromisoformat(commit["commit"]["committer"]["date"].replace("Z", "+00:00"))
        if not re.fullmatch("[0-9a-f]{40}", sha) or timestamp > cutoff:
            raise ValueError("unexpected upstream main commit or timestamp")
        info = json.loads(read_url(f"{PROXY}/@v/{sha}.info"))
        if info["Origin"]["Hash"] != sha:
            raise ValueError("Go proxy resolved a different upstream commit")
        candidate = info["Version"]
        reason = "already on the eligible upstream main commit"
    if candidate == current:
        return None, reason
    base = json.loads(read_url(f"{PROXY}/@v/{current}.info"))["Origin"]["Hash"]
    head = info["Origin"]["Hash"]
    if not all(re.fullmatch("[0-9a-f]{40}", value) for value in (base, head)):
        raise ValueError("missing upstream Git identity")
    comparison = json.loads(read_url(f"{WHATSMEOW_API}/compare/{base}...{head}?per_page=1"))
    if comparison["status"] == "identical" and tagged:
        return candidate, reason
    if comparison["status"] != "ahead":
        return None, "eligible upstream version is not a descendant of the current pin"
    return candidate, reason


def discover(root, name):
    if name == "whatsmeow":
        current = read_json(root / PROVENANCE)["version"]
        versions = read_url(PROXY + "/@v/list").decode().splitlines()
        candidate, reason = native_release(current, versions)
    else:
        package = NPM[name]
        current = read_json(root / "package-lock.json")["packages"]["node_modules/" + package]["version"]
        # The npm latest tag may itself be an RC (Baileys). Published, nondeprecated
        # stable SemVer versions also cover upstream's maintenance release lines.
        data = json.loads(read_url(REGISTRY + package))
        if data["name"] != package:
            raise ValueError("unexpected registry package identity")
        versions = (v for v, meta in data["versions"].items() if not meta.get("deprecated"))
        candidate = stable_after(current, versions)
        reason = "no newer stable npm release"
    return {"name": name, "current": current, "candidate": candidate,
            "status": "available" if candidate else reason}


if __name__ == "__main__":
    import sys
    root = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    for transport in (*NPM, "whatsmeow"):
        print(json.dumps(discover(root, transport)), flush=True)
