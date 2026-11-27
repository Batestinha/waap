"""Resolve Debian's signed snapshots and PGDG archive against the actual WABP image."""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import shlex
import subprocess
import uuid

from promotion import wait_for_release_lane
from qualification import HOST, HERE

STAMP = r"[0-9]{8}T000000Z"
VERSION = r"[0-9][0-9a-zA-Z.+:~-]*"
PACKAGE_LINE = re.compile(r"(?m)^    ([a-z][a-z0-9+.-]+)(?:=(" + VERSION + r"))? \\$" )
PG_ADD = re.compile(r"(?m)^ADD --checksum=sha256:([0-9a-f]{64}) (https://apt-archive\.postgresql\.org/[^ ]+/([^ /]+)_([^ /_]+)_(all|amd64|arm64)\.deb) (/tmp/wabp-packages/[^\s]+)$")
SNAPSHOT = re.compile(r"(https?://snapshot\.debian\.org/archive/(?:debian|debian-security)/)(" + STAMP + r")(?= )")


def source_packages(docker):
    snapshots = SNAPSHOT.findall(docker)
    if len(snapshots) != 3 or len(set(stamp for _, stamp in snapshots)) != 1:
        raise ValueError("expected the three pinned Debian bookworm suites")
    apt = dict(PACKAGE_LINE.findall(docker))
    pg = {f"{name}:{arch}": {"version": version, "url": url, "sha256": digest, "destination": dest}
          for digest, url, name, version, arch, dest in PG_ADD.findall(docker)}
    majors = {name.split(":")[0].removeprefix("postgresql-client-") for name in pg if re.match(r"postgresql-client-\d+:", name)}
    if len(majors) != 1 or len(pg) != 5 or "chromium" not in apt:
        raise ValueError("incomplete browser or PGDG package inventory")
    return snapshots[0][1], apt, pg, majors.pop()


def resolve_apt(image, packages, major, stamp):
    wait_for_release_lane()
    name = "wabp-runtime-resolver-" + uuid.uuid4().hex[:16]
    spec = json.dumps({"snapshot": stamp, "packages": sorted(packages), "pgMajor": major})
    command = ["sudo", "-n", "timeout", "720", "/usr/local/libexec/topomare-guarded-build", "run", "--profile",
               "/etc/topomare/host-profile.json", "--expected-growth-gib", "1", "--label", name,
               "--", "docker", "run", "--name", name, "--label", "de.topomare.resolver=" + name,
               "--rm", "-i", "--pull=never", "--cgroup-parent=topomare-work-heavy.slice",
               "--cpus=1", "--cpu-shares=128", "--memory=1024m", "--memory-swap=1024m",
               "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
               "--tmpfs", "/tmp:rw,nosuid,nodev,size=640m,mode=1777", "--user=0:0",
               "--entrypoint=node", image, "-", spec]
    print("Guarded OS resolver", name, flush=True)
    try:
        result = subprocess.run(["ssh", "-o", "BatchMode=yes", HOST, shlex.join(command)],
                                input=(HERE / "os-plan.cjs").read_text(), capture_output=True,
                                text=True, timeout=750)
        if result.returncode:
            raise RuntimeError("OS package resolution failed: " + (result.stderr or result.stdout)[-1800:])
        return json.loads(result.stdout.strip().splitlines()[-1])
    finally:
        # Docker removes the container normally, including on an apt error. Recover
        # only this exact job after an SSH timeout or a broken connection.
        clean = ('if [ "$(sudo -n docker inspect -f \'{{index .Config.Labels "de.topomare.resolver"}}\' ' +
                 name + ' 2>/dev/null)" = ' + name + ' ]; then sudo -n docker rm -fv ' + name + '; fi')
        subprocess.run(["ssh", "-o", "BatchMode=yes", HOST, clean], check=True, timeout=25)


def apply_os_plan(docker, plan, advance_base=False):
    old_stamp, apt, pg, _ = source_packages(docker)
    stamp = plan["snapshot"]
    if not re.fullmatch(STAMP, stamp) or stamp < old_stamp or set(plan["pins"]) != set(apt) or set(plan["pgFiles"]) != set(pg):
        raise ValueError("inconsistent package plan")
    for value in [*plan["pins"].values(), *plan["upgrades"].values()]:
        if not re.fullmatch(VERSION, value):
            raise ValueError("invalid signed package version")
    debian_changed = bool(advance_base or plan["upgrades"] or apt != plan["pins"])
    if debian_changed:
        docker = SNAPSHOT.sub(lambda m: m.group(1) + stamp, docker)
        docker = PACKAGE_LINE.sub(lambda m: '    ' + m.group(1) + '=' + plan['pins'][m.group(1)] + ' ' + chr(92), docker)
        upgrade = "apt-get -y --no-install-recommends --with-new-pkgs --no-remove upgrade;"
        if upgrade not in docker:
            anchor = "  apt-get update; " + chr(92)
            if docker.count(anchor) != 1:
                raise ValueError("ambiguous Debian install stage")
            docker = docker.replace(anchor, anchor + "\n  " + upgrade + " " + chr(92))
    def replacement(m):
        _, _, package, _, arch, dest = m.groups()
        v = plan["pgFiles"][package + ":" + arch]
        if (not re.fullmatch(VERSION, v["version"]) or not re.fullmatch("[0-9a-f]{64}", v["sha256"])
                or not v["url"].startswith("https://apt-archive.postgresql.org/pub/repos/apt/pool/")
                or "/../" in v["url"] or not v["url"].endswith("/" + package + "_" + v["version"] + "_" + arch + ".deb")):
            raise ValueError("invalid archive package result")
        return "ADD --checksum=sha256:" + v["sha256"] + " " + v["url"] + " " + dest
    docker = PG_ADD.sub(replacement, docker)
    return docker, {"snapshot": stamp if debian_changed else old_stamp, "packages": plan["pins"],
                    "archivePackages": {k: v["version"] for k, v in plan["pgFiles"].items()}}


def os_candidate(docker, image, advance_base):
    _, packages, _, major = source_packages(docker)
    stamp = (datetime.now(timezone.utc) - timedelta(days=1)).strftime("%Y%m%dT000000Z")
    plan = resolve_apt(image, packages, major, stamp)
    updated, inventory = apply_os_plan(docker, plan, advance_base)
    return updated, inventory, sorted(plan["upgrades"])
