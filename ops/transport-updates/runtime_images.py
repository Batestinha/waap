"""Resolve the official, distribution-specific OCI indexes used by WABP's Dockerfile."""
from datetime import datetime
import hashlib
import json
import re
import urllib.parse
import urllib.request

# Stay on the release lines selected by the Dockerfile. An index pins both supported architectures.
CHANNELS = {
    "node": ("node", "app", "22-bookworm-slim", "NODE_VERSION"),
    "go": ("golang", "whatsmeow-daemon", "1.26-bookworm", "GOLANG_VERSION"),
    "docker": ("docker", "docker-cli", "29-cli", "DOCKER_VERSION"),
}
ACCEPT = ", ".join(("application/vnd.oci.image.index.v1+json",
                    "application/vnd.docker.distribution.manifest.list.v2+json",
                    "application/vnd.oci.image.manifest.v1+json",
                    "application/vnd.docker.distribution.manifest.v2+json"))
DIGEST = r"sha256:[0-9a-f]{64}"


def fetch(url, headers=None):
    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=30) as response:
        payload = response.read(4 * 1024 * 1024 + 1)
    if len(payload) > 4 * 1024 * 1024:
        raise ValueError("upstream image metadata exceeds 4 MiB")
    return payload


def version_tuple(raw):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", raw):
        raise ValueError("expected a stable three-part runtime version")
    return tuple(map(int, raw.split(".")))


def inspect_index(repo, digest, headers, version_key):
    def document(kind, expected):
        if not re.fullmatch(DIGEST, expected):
            raise ValueError("invalid official image digest")
        body = fetch(f"https://registry-1.docker.io/v2/library/{repo}/{kind}/{expected}", headers)
        if "sha256:" + hashlib.sha256(body).hexdigest() != expected:
            raise ValueError("official index, manifest or configuration digest mismatch")
        return json.loads(body)
    index = document("manifests", digest)
    result = {}
    for arch in ("amd64", "arm64"):
        entries = [entry for entry in index["manifests"] if entry.get("platform", {}).get("os") == "linux"
                   and entry["platform"].get("architecture") == arch]
        if len(entries) != 1:
            raise ValueError("missing or ambiguous official Linux " + arch + " manifest")
        manifest = document("manifests", entries[0]["digest"])
        cfg = document("blobs", manifest["config"]["digest"])
        if (cfg["architecture"], cfg["os"]) != (arch, "linux"):
            raise ValueError("unexpected image configuration platform")
        env = dict(line.split("=", 1) for line in cfg["config"]["Env"] if "=" in line)
        result[arch] = {"version": env[version_key], "created": cfg["created"],
                        "digest": entries[0]["digest"]}
        if repo == "docker":
            result[arch]["compose"] = env["DOCKER_COMPOSE_VERSION"]
    return result


def image_candidate(dockerfile, component):
    repo, stage, tag, key = CHANNELS[component]
    prefix = f"FROM docker.io/library/{repo}@"
    pattern = r"(?m)^" + re.escape(prefix) + "(" + DIGEST + ")" + re.escape(" AS " + stage) + "$"
    digests = re.findall(pattern, dockerfile)
    if len(digests) != 1:
        raise ValueError(f"expected one immutable {component} base for {stage}")
    old = digests[0]
    tag_meta = json.loads(fetch(f"https://hub.docker.com/v2/namespaces/library/repositories/{repo}/tags/{tag}"))
    new = tag_meta["digest"]
    if tag_meta["name"] != tag or not re.fullmatch(DIGEST, new):
        raise ValueError("unexpected Docker Official Images tag response")
    token = json.loads(fetch("https://auth.docker.io/token?" + urllib.parse.urlencode({
        "service": "registry.docker.io", "scope": "repository:library/" + repo + ":pull"})))["token"]
    headers = {"Accept": ACCEPT, "Authorization": "Bearer " + token}
    previous = inspect_index(repo, old, headers, key)
    proposed = inspect_index(repo, new, headers, key) if old != new else previous
    for arch, row in proposed.items():
        before = previous[arch]
        same_line = 2 if component == "go" else 1
        current, candidate = version_tuple(before["version"]), version_tuple(row["version"])
        if candidate[:same_line] != current[:same_line] or candidate < current:
            raise ValueError(f"{component} candidate leaves its release line or downgrades")
        if old != new and datetime.fromisoformat(row["created"]) < datetime.fromisoformat(before["created"]):
            raise ValueError("official image candidate predates the current configuration")
        if component == "docker" and version_tuple(row["compose"]) < version_tuple(before["compose"]):
            raise ValueError("candidate downgrades Docker Compose")
    if proposed["amd64"]["version"] != proposed["arm64"]["version"]:
        raise ValueError("architectures disagree on runtime version")
    changes = {"name": component, "channel": tag, "current": old, "candidate": new if old != new else None,
               "version": proposed["amd64"]["version"], "architectures": proposed}
    if old == new:
        return dockerfile, changes
    replacement = prefix + new + " AS " + stage
    updated = re.sub(pattern, lambda _: replacement, dockerfile)
    comment = re.compile(r"(?m)^# " + repo + r":[^\n]+\n" + re.escape(replacement))
    suffix = "-bookworm" if component == "go" else "-cli" if component == "docker" else "-bookworm-slim"
    updated = comment.sub("# " + repo + ":" + proposed["amd64"]["version"] + suffix + "\n" + replacement, updated)
    return updated, changes
