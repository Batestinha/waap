import copy
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from monitor_health import CandidateCompatibilityError, await_monitor, qualify_monitor
from runtime_images import image_candidate
from qualification import qualify_inventory
from runtime import MANIFEST, SOURCE_INPUTS, refresh_transport_inventory, selection_sha256
from runtime_libraries import eligible_go_update, library_plan
from runtime_os import apply_os_plan, source_packages
from run import apply_runtime, held_runtime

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

    def test_transport_release_rebinds_inventory_and_measures_the_overlay(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for relative in SOURCE_INPUTS:
                p = work / relative
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text("{}")
            lock = {"packages": {"": {"dependencies": {"whatsapp-web.js": "1.35.0"}},
                                 "node_modules/whatsapp-web.js": {"version": "1.35.0"}}}
            (work / "package-lock.json").write_text(json.dumps(lock))
            self.assertIsNone(refresh_transport_inventory(work))
            manifest = work / MANIFEST
            manifest.parent.mkdir(parents=True)
            manifest.write_text('{"os":{"snapshot":"immutable"}}')
            sha = refresh_transport_inventory(work)
            self.assertEqual(sha, refresh_transport_inventory(work))
            spec = json.loads(manifest.read_bytes())
            self.assertEqual(spec["npm"], {"whatsapp-web.js": "1.35.0"})
            self.assertEqual(spec["os"], {"snapshot": "immutable"})
            docker = qualify_inventory(work, "FROM baseline AS updated\n")
            self.assertIn("--qualify " + sha, docker)
            self.assertIn("--live " + sha, docker)
            full = qualify_inventory(work, "FROM app AS updated\n", check_sdk=True)
            self.assertIn("npm ci --include=dev --ignore-scripts --prefix packages/plugin-sdk", full)
            self.assertIn("npm --prefix packages/plugin-sdk run build", full)

    def test_module_with_only_pseudo_versions_can_move_forward(self):
        old = "v0.0.0-20261010110000-111111111111"
        new = "v0.0.0-20261110110000-222222222222"
        self.assertTrue(eligible_go_update(old, new))
        self.assertFalse(eligible_go_update(new, old))
        self.assertFalse(eligible_go_update("v1.1.0", "v1.2.0-rc1"))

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
        with self.assertRaisesRegex(RuntimeError, "private-probe"):
            qualify_monitor(report, report, True)
        fixture["probes"] = fixture["viewport"]
        qualify_monitor(report, report, True)

    def test_selection_matches_on_snapshot_date_only(self):
        plan = {"os": {"snapshot": "20261126", "packages": {"chromium": "156.0.0"}},
                "images": {"node": {"reference": "exact-base"}}}
        changes = {"libc6": "2.36"}
        digest = selection_sha256(plan, changes)
        plan["os"]["snapshot"] = "20261203"
        self.assertEqual(digest, selection_sha256(plan, changes))
        self.assertNotEqual(digest, selection_sha256(plan, {"libc6": "2.37"}))
        plan["os"]["packages"]["chromium"] = "156.0.1"
        self.assertNotEqual(digest, selection_sha256(plan, changes))

    def test_rollback_hold_survives_revert_unrelated_code_and_a_later_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid",
                                               *args], cwd=root, text=True).strip()
            git("init", "-q")
            adapter = root / "src/platform/operatorConsole/whatsappWebCompact.ts"
            adapter.parent.mkdir(parents=True)
            adapter.write_text("original")
            service = adapter.with_name("operationsService.ts")
            service.write_text("showCommandHelp()\ngetPrivateProbeStatuses()\n")
            git("add", "src")
            git("commit", "-qm", "base")
            base = git("rev-parse", "HEAD")
            adapter.write_text("rejected")
            git("commit", "-qam", "candidate")
            rejected = git("rev-parse", "HEAD")
            git("revert", "--no-edit", rejected)
            (root / "src/unrelated.ts").touch()
            service.write_text("showExpandedCommandHelp()\ngetPrivateProbeStatuses()\n")
            git("add", "src")
            git("commit", "-qm", "unrelated app change")
            path = root / ("rolled-back-" + rejected + ".json")
            record = {"kind": "runtime-dependencies", "base": base, "revision": rejected,
                      "runtimeManifestSha256": "signed", "rejectedWebBuild": "1.0"}
            path.write_text(json.dumps(record))
            result = {"candidate": "signed", "selectionSha256": "versions"}
            monitor = {"build": "published-newer", "accounts": [{"fixture": True, "viewport": "1.0", "issues": []}]}
            with patch("run.STATE", root), patch("run.read_monitor", return_value=monitor):
                self.assertEqual(held_runtime(root, "HEAD", result)["status"], "held")
                self.assertEqual(json.loads(path.read_bytes()), record)
                held_runtime(root, "HEAD", result, remember=True)
                later = dict(result, candidate="new-snapshot")
                self.assertEqual(held_runtime(root, "HEAD", later)["rejectedRevision"], rejected)
                self.assertIsNone(held_runtime(root, "HEAD", dict(later, selectionSha256="fixed-library")))
                monitor["accounts"][0]["viewport"] = "2.0"
                self.assertIsNone(held_runtime(root, "HEAD", later))
                monitor["accounts"][0]["viewport"] = "1.0"
                service.write_text("showExpandedCommandHelp()\ngetPrivateProbeStatuses({ startIfIdle: true })\n")
                git("commit", "-qam", "repair private probe wiring")
                self.assertIsNone(held_runtime(root, "HEAD", later))
                git("revert", "--no-edit", "HEAD")
                adapter.write_text("fixed")
                git("commit", "-qam", "adapter repair")
                self.assertIsNone(held_runtime(root, "HEAD", later))

    def test_explicit_retry_still_requires_qualification(self):
        from contextlib import nullcontext
        result = {"candidate": "digest", "selectionSha256": "selection", "status": "available"}
        with patch("run.upstream", return_value="base"), patch("run.live_images", return_value={}), \
                patch("run.checkout", return_value=nullcontext(ROOT)), patch("run.runtime_plan", return_value=result), \
                patch("run.held_runtime", return_value={"status": "held"}), patch("run.subprocess.run"), \
                patch("run.command", return_value="revision"), patch("run.qualification", side_effect=ValueError("fixture")), \
                patch("run.resume") as release:
            self.assertEqual(apply_runtime(ROOT)["status"], "held")
            with self.assertRaisesRegex(ValueError, "fixture"):
                apply_runtime(ROOT, retry_held=True)
            release.assert_not_called()

    def test_restarting_a_rejected_activation_cannot_switch_the_images(self):
        spec = importlib.util.spec_from_file_location("activation_fixture", Path(__file__).with_name("activate-host.py"))
        host = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(host)
        rev = "a" * 40
        refs = {role: host.REGISTRY + "0" * 64 for role in host.ROLES}
        request = {"kind": "runtime-dependencies", "revision": rev, "images": refs, "baseImages": refs,
                   "runtimeManifestSha256": "1" * 64, "compatibilityCanary": True}
        with tempfile.TemporaryDirectory() as tmp:
            release = Path(tmp) / ("wabp-transport-" + rev[:12])
            release.mkdir()
            (release / "deployment.json").write_text(json.dumps({"request": request, "plan": {}, "status": "rolled-back"}))
            with patch.object(host, "RECEIPTS", Path(tmp)), patch.object(host.coordinated, "select") as select, \
                    self.assertRaisesRegex(ValueError, "already rolled back"):
                host.apply(request, preflight=False)
            select.assert_not_called()

    def test_rollback_evidence_keeps_stage_and_omits_fixture_identifiers(self):
        fixture = {"id": "private-id", "fixture": True, "viewport": "1.0", "languages": ["en_GB"],
                   "stage": "pt_PT · attachment preview", "issues": ["viewport", "probeSession"]}
        report = {"image": "candidate", "at": 20, "offlineAt": 20, "build": "1.0", "tested": ["1.0"],
                  "issues": [], "accounts": [fixture]}
        with patch("monitor_health.compatibility_snapshot", return_value=report), self.assertRaises(CandidateCompatibilityError) as caught:
            await_monitor(report, "candidate", 10, True)
        evidence = caught.exception.evidence
        self.assertEqual(evidence["fixtures"][0]["stage"], fixture["stage"])
        self.assertEqual(evidence["fixtures"][0]["issues"], fixture["issues"])
        self.assertNotIn("private-id", json.dumps(evidence))

    def test_production_bundle_accepts_only_the_monitor_fixtures(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for directory in ("scripts", "tests/wa", "src/plugins/official/nl-assistant",
                              "dist/src/plugins/official/nl-assistant", "language-packs/pt-PT"):
                (work / directory).mkdir(parents=True)
            checker = "scripts/check-plugin-bundle.mjs"
            shutil.copyfile(ROOT / checker, work / checker)
            (work / "package.json").write_text('{"dependencies":{}}')
            pack = work / "language-packs/pt-PT"
            (pack / "language-pack.json").write_text('{"namespaces":["core","official.nl-assistant"]}')
            (pack / "official.nl-assistant.json").write_text("{}")
            (work / ".dockerignore").write_text("tests\n!tests/wa/**\n")
            fixture = work / "tests/wa/journey.ts"
            fixture.touch()
            result = lambda: subprocess.run(["node", checker, "--image"], cwd=work, capture_output=True, text=True)
            self.assertEqual(result().returncode, 0)
            extra = work / "tests/development.ts"
            extra.touch()
            self.assertIn("Undeclared test input", result().stderr)
            extra.unlink()
            fixture.unlink()
            self.assertIn("Missing production compatibility fixture", result().stderr)
