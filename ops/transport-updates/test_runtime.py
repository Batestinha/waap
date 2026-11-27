import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from monitor_health import qualify_monitor
from runtime_images import image_candidate
from runtime_libraries import library_plan
from runtime_os import apply_os_plan, source_packages
from run import apply_runtime

ROOT = Path(__file__).resolve().parents[2]


class RuntimeReleases(unittest.TestCase):
    def test_snapshot_advances_for_transitive_packages_only(self):
        docker = (ROOT / "Dockerfile").read_text()
        previous, pins, pg, _ = source_packages(docker)
        pins["ffmpeg"] = pins["ffmpeg"] or "7:5.1.9-0+deb12u1"
        plan = {"snapshot": previous, "pins": pins, "pgFiles": pg, "upgrades": {}}
        baseline, _ = apply_os_plan(docker, plan)
        future = "20991125T000000Z"
        plan["snapshot"] = future
        self.assertEqual(apply_os_plan(baseline, plan)[0], baseline)
        changed, inventory = apply_os_plan(baseline, dict(plan, upgrades={"libc6": "2.36-9+deb12u14"}))
        self.assertEqual(changed.count("/" + future + " "), 3)
        self.assertEqual(inventory["snapshot"], future)
        self.assertEqual(changed.count("--with-new-pkgs --no-remove upgrade"), 1)
        bad = copy.deepcopy(plan)
        bad["pgFiles"][next(iter(pg))]["url"] = "https://example.invalid/package.deb"
        with self.assertRaises(ValueError):
            apply_os_plan(docker, bad)

    def test_registry_refuses_a_downgrade_or_release_line_change(self):
        old, new = "sha256:" + "1" * 64, "sha256:" + "2" * 64
        tag = {"name": "22-bookworm-slim", "digest": new}
        def platforms(version):
            return {a: {"version": version, "created": "2026-01-01T00:00:00Z"} for a in ("amd64", "arm64")}
        for version in ("22.2.0", "23.0.0"):
            with self.subTest(version=version), patch("runtime_images.fetch", side_effect=[json.dumps(tag), '{"token":"fixture"}']), \
                    patch("runtime_images.inspect_index", side_effect=[platforms("22.3.0"), platforms(version)]):
                with self.assertRaisesRegex(ValueError, "release line or downgrades"):
                    image_candidate("FROM docker.io/library/node@" + old + " AS app", "node")

    def test_resolver_failure_restores_both_manifests(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for name in ("package.json", "package-lock.json"):
                (work / name).write_text("original")
            def broken(root, _cache):
                (root / "package.json").write_text("partly updated")
                (root / "package-lock.json").write_text("bad")
                raise ValueError("protected dependency")
            with patch("runtime_libraries.npm_plan", side_effect=broken), self.assertRaises(ValueError):
                library_plan(work, "npm")
            for p in work.iterdir():
                self.assertEqual(p.read_text(), "original")

    def test_discovery_never_commits_or_promotes(self):
        from contextlib import nullcontext
        result = {"candidate": "fixture-digest", "status": "available"}
        with patch("run.upstream", return_value="baseline"), patch("run.live_images", return_value={}), \
                patch("run.checkout", return_value=nullcontext(ROOT)), patch("run.runtime_plan", return_value=result), \
                patch("run.qualification", side_effect=AssertionError), patch("run.subprocess.run", side_effect=AssertionError):
            self.assertEqual(apply_runtime(ROOT, check_only=True), result)

    def test_runtime_candidate_needs_each_real_fixture_language(self):
        fixture = {"id": "test", "viewport": "2.3000.100", "fixture": True, "issues": [], "languages": ["en_GB"]}
        report = {"build": fixture["viewport"], "tested": [fixture["viewport"]], "offlineAt": 1, "issues": [], "accounts": [fixture]}
        with self.assertRaisesRegex(RuntimeError, "language"):
            qualify_monitor(report, report, True)
        fixture["languages"] += ["pt_PT", "es_ES", "ar_AR"]
        qualify_monitor(report, report, True)
