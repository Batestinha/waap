import importlib.util
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from repairs import allowed, components, fingerprint, inspect_report, source_repair

spec = importlib.util.spec_from_file_location("host_activation", Path(__file__).with_name("activate-host.py"))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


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
