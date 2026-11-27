from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from repairs import allowed, components, fingerprint, inspect_report, source_repair
import run

import monitor_health as host


def report(issues=(), account_issues=()):
    return {"image": "running", "at": int(time.time()*1000), "build": "2.3000.1", "tested": ["2.3000.1"],
            "offlineAt": 1234, "issues": list(issues), "accounts": [
                {"id": "fixture", "viewport": "2.3000.1", "probes": "2.3000.1", "fixture": True, "issues": list(account_issues)}]}


class RepairTests(unittest.TestCase):
    def test_only_confirmed_failures_select_components(self):
        self.assertEqual(components(report(["runner"], ["runtimeStop", "viewportSession", "probeSession"])), [])
        self.assertEqual(components(report(["suite:Baileys patches", "suite:compact layout"],
                                           ["viewport", "probe:example.read"])), ["baileys", "private-probes", "web-viewer"])
        self.assertFalse(allowed("web-viewer", "src/platform/webCompatibility/groupInfo.ts"))
        self.assertFalse(allowed("whatsmeow", "src/platform/transport/whatsmeow/internal/daemon/fixture_test.go"))
        self.assertFalse(allowed("whatsmeow", "src/platform/transport/whatsmeow/internal/lifecyclebroker/broker.go"))
        self.assertFalse(allowed("baileys", "patches/whatsapp-web.js+1.0.patch"))

    @patch("repairs.live_images", return_value={"console": "running"})
    def test_dry_check_and_stale_report(self, _):
        data = report(account_issues=["viewport"])
        self.assertEqual(inspect_report(None, data, {}, True)["status"], "detected")
        first = fingerprint(data, "web-viewer", "candidate")
        data["at"] -= 4 * 3600_000
        self.assertEqual(fingerprint(data, "web-viewer", "candidate"), first)
        self.assertIn("waiting", inspect_report(None, data, {}, False)["status"])

    def test_live_gate_rejects_untested_missing_and_unavailable_fixtures(self):
        original = report(account_issues=["viewport"])
        host.qualify_monitor(original, report())
        for change in ({"fixture": False}, {"issues": ["viewportSession"]}, {"issues": ["viewport"]}, {"viewport": None}):
            after = report()
            after["accounts"][0].update(change)
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                host.qualify_monitor(original, after)
        with self.assertRaises(RuntimeError):
            host.qualify_monitor(original, dict(report(), tested=[]))

    def test_gate_waits_for_the_exact_image_and_a_fresh_offline_run(self):
        original = report()
        stale = dict(original, image="candidate", at=3000, offlineAt=100)
        current = dict(stale, offlineAt=2500)
        with patch.object(host, "compatibility_snapshot", side_effect=[original, stale, current]), patch.object(host.time, "sleep") as sleep:
            result = host.await_monitor(original, "candidate", 2000)
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(result, {"checkedAt": 3000, "webBuild": original["build"], "fixtureAccounts": 1})

    def test_release_waits_for_the_previous_monitor_to_return_its_runtime(self):
        sample = report()
        with patch.object(host, "compatibility_snapshot", side_effect=[dict(sample, busy=True), sample]), patch.object(host.time, "sleep") as sleep:
            self.assertEqual(host.await_baseline(sample["image"]), sample)
        sleep.assert_called_once()

    def test_verified_host_rollback_restores_source_and_releases_the_pending_pin(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            origin, repo = root / "remote", root / "source"
            def git(cwd, *args):
                return subprocess.check_output(["git", *args], cwd=cwd, text=True, stderr=subprocess.DEVNULL).strip()
            git(root, "init", "--bare", "-q", str(origin))
            git(root, "init", "-q", str(repo))
            git(repo, "config", "user.name", "Fixture")
            git(repo, "config", "user.email", "fixture@invalid")
            git(repo, "remote", "add", "origin", str(origin))
            source = repo / "viewer"
            source.write_text("baseline")
            git(repo, "add", "viewer")
            git(repo, "commit", "-qm", "baseline")
            base = git(repo, "rev-parse", "HEAD")
            source.write_text("candidate")
            git(repo, "commit", "-qam", "candidate")
            rev = git(repo, "rev-parse", "HEAD")
            git(repo, "push", "-q", "origin", "HEAD:refs/heads/main")
            branch_ref = "refs/heads/automation/transport-" + rev[:12]
            git(repo, "push", "-q", "origin", "HEAD:" + branch_ref)
            (repo / "another-feature").write_text("retain")
            git(repo, "add", "another-feature")
            git(repo, "commit", "-qm", "concurrent feature")
            git(repo, "push", "-q", "origin", "HEAD:refs/heads/main")
            git(repo, "update-ref", run.PIN, rev)
            pending = root / "pending.json"
            pending.write_text("{}")
            with patch.object(run, "STATE", root), patch.object(run, "PENDING", pending), \
                 patch.object(run, "promote", side_effect=subprocess.CalledProcessError(1, ["fixture"])), \
                 patch.object(run, "remote", return_value="rolled-back"):
                self.assertEqual(run.resume(repo, {"kind": "web-compatibility", "base": base, "revision": rev}), "rolled-back")
            self.assertEqual(git(origin, "show", "main:viewer"), "baseline")
            self.assertEqual(git(origin, "show", "main:another-feature"), "retain")
            restored = git(origin, "rev-parse", "main")
            run.restore_candidate_source(repo, rev, base)
            self.assertEqual(git(origin, "rev-parse", "main"), restored)
            self.assertFalse(pending.exists())
            self.assertFalse(git(repo, "ls-remote", "origin", branch_ref))
            self.assertTrue((root / ("rolled-back-" + rev + ".json")).exists())

    def test_same_build_repair_restores_only_an_isolated_source_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid",
                                                *args], cwd=root, text=True).strip()
            git("init", "-q")
            git("remote", "add", "origin", str(root))
            path = "src/platform/operatorConsole/whatsappWebCompact.ts"
            (root / path).parent.mkdir(parents=True)
            (root / path).write_text("export const ok = true;\n")
            git("add", path)
            git("commit", "-qm", "passing")
            good = git("rev-parse", "HEAD")
            (root / path).write_text("export const ok = false;\n")
            git("commit", "-qam", "regression")
            base = git("rev-parse", "HEAD")
            self.assertEqual(source_repair(root, base, "web-viewer", good), ("restore", good, [path]))
            self.assertIsNone(source_repair(root, base, "private-probes", good))
            (root / path).write_text("export const ok = 'fixed';\n")
            git("commit", "-qam", "scoped fix")
            repair = git("rev-parse", "HEAD")
            git("branch", "compatibility-repair/web-viewer")
            self.assertEqual(source_repair(root, base, "web-viewer", good), ("source", repair, [path]))
            (root / "tests").mkdir()
            (root / "tests/test.js").write_text("throw Error();\n")
            git("add", "tests")
            git("commit", "--amend", "--no-edit", "-q")
            git("branch", "-f", "compatibility-repair/web-viewer")
            with self.assertRaisesRegex(ValueError, "outside its component"):
                source_repair(root, base, "web-viewer", good)


if __name__ == "__main__":
    unittest.main()
