"""Prepare one reproducible WABP runtime cohort in the release controller's isolated checkout."""
import hashlib
import json
from pathlib import Path
import re
import subprocess

from qualification import command
from releases import NATIVE, read_json
from runtime_images import CHANNELS, image_candidate
from runtime_os import os_candidate
from runtime_libraries import library_plan, source_hash

MANIFEST = Path("ops/dependencies/runtime-release.json")
SOURCE_INPUTS = (Path("package.json"), Path("package-lock.json"), Path("packages/plugin-sdk/package.json"),
                 Path("packages/plugin-sdk/package-lock.json"), NATIVE / "go.mod", NATIVE / "go.sum")


def source_inventory(work):
    lock = read_json(work / "package-lock.json")["packages"]
    direct = {**lock[""].get("dependencies", {}), **lock[""].get("devDependencies", {})}
    return {"npm": {name: lock["node_modules/"+name]["version"] for name, spec in sorted(direct.items())
                    if not spec.startswith(("file:", "workspace:"))},
            "sourceHashes": {str(p): source_hash(work / p) for p in SOURCE_INPUTS}}


def refresh_transport_inventory(work):
    path = work / MANIFEST
    if not path.is_file():
        return None
    # A provider update changes its lock and native bytes while preserving the
    # qualified Node, OS, Go and browser inputs.
    spec = read_json(path)
    spec.update(source_inventory(work))
    document = json.dumps(spec, indent=2, sort_keys=True) + "\n"
    if path.read_text() != document:
        path.write_text(document)
    return hashlib.sha256(document.encode()).hexdigest()


def selection_sha256(inventory, upgrades):
    # An identical set of package versions can appear in many daily snapshots.
    # Retain the full snapshot-bound digest for signing and provenance.
    os_inputs = {k: v for k, v in inventory["os"].items() if k != "snapshot"}
    inputs = dict(inventory, os=dict(os_inputs, upgrades=upgrades))
    return hashlib.sha256(json.dumps(inputs, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def plan(work, bases):
    docker = work / "Dockerfile"
    original = docker.read_text()
    updated = original
    image_inputs = {}
    changes = []
    held = {}
    for component in CHANNELS:
        updated, item = image_candidate(updated, component)
        image_inputs[component] = item
        if item["candidate"]:
            changes.append(component)
    before_os = updated
    updated, os_inputs, upgraded = os_candidate(updated, bases["application"], bool(image_inputs["node"]["candidate"]))
    if updated != before_os:
        if ("/" + os_inputs["snapshot"] + " ") not in before_os:
            changes.append("Debian snapshot and browser packages")
        if [l for l in updated.splitlines() if l.startswith("ADD --checksum")] != [
                l for l in before_os.splitlines() if l.startswith("ADD --checksum")]:
            changes.append("PostgreSQL client packages")
    if updated != original:
        docker.write_text(updated)
    mod = work / NATIVE / "go.mod"
    if image_inputs["go"]["candidate"]:
        source = mod.read_text()
        source, count = re.subn(r"(?m)^toolchain go[0-9]+\.[0-9]+\.[0-9]+$",
                                "toolchain go" + image_inputs["go"]["version"], source)
        if count != 1:
            raise ValueError("ambiguous Go toolchain directive")
        mod.write_text(source)
    libraries = {}
    for manager in ("npm", "plugin-sdk", "go"):
        try:
            libraries[manager] = library_plan(work, manager)
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            held[manager] = str(error)[:1400]
        if libraries.get(manager):
            changes.append(manager + " libraries")
    modified = command(["git", "diff", "--name-only"], cwd=work).splitlines()
    allowed = {"Dockerfile", *map(str, SOURCE_INPUTS)}
    if not set(modified) <= allowed:
        raise ValueError("runtime resolver changed an unexpected source path")
    expected = {
        "schemaVersion": 1,
        "images": {name: {"reference": "docker.io/library/" + CHANNELS[name][0] + "@" + (item["candidate"] or item["current"]),
                          "version": item["version"], "architectures": item["architectures"]} for name, item in image_inputs.items()},
        "os": os_inputs,
        **source_inventory(work)
    }
    summary = {"name": "WABP runtime", "changes": changes, "held": held,
               "images": {name: {"current": v["current"], "candidate": v["candidate"], "version": v["version"]}
                          for name, v in image_inputs.items()},
               "debian": {"snapshot": os_inputs["snapshot"], "chromium": os_inputs["packages"]["chromium"],
                          "upgradablePackages": sorted(upgraded)}, "archive": os_inputs["archivePackages"],
               "libraries": libraries}
    document = json.dumps(expected, indent=2, sort_keys=True) + "\n"
    if not modified and (work / MANIFEST).exists() and (work / MANIFEST).read_text() == document:
        return dict(summary, status="held" if held else "current", candidate=None)
    (work / MANIFEST).write_text(document)
    digest = hashlib.sha256(document.encode()).hexdigest()
    return dict(summary, status="available", candidate=digest, selectionSha256=selection_sha256(expected, upgraded),
                manifest=str(MANIFEST))
