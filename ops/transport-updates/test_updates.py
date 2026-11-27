import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import stat
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import coordinated
from candidate import covered_conflicts, replay
from qualification import NATIVE_EVIDENCE_COPY, isolated_native_change, pristine_proof
from releases import native_release, stable_after


class Releases(unittest.TestCase):
    def test_rc_waits_for_stable_and_never_downgrades(self):
        tags = ["6.7.25", "7.0.0-rc15", "8.0.0-alpha.1"]
        self.assertIsNone(stable_after("7.0.0-rc14", tags))
        self.assertEqual(stable_after("7.0.0-rc14", tags + ["7.0.0"]), "7.0.0")
        self.assertEqual(stable_after("1.9.9", ["1.10.1", "1.11.0-alpha", "1.10.0"]), "1.10.1")

    def test_go_uses_stable_tag_in_preference_to_main(self):
        with patch("releases.read_url", side_effect=AssertionError("should not query main")):
            self.assertIsNone(native_release("v1.0.0", ["v1.0.0", "v2.0.0-beta"])[0])

    def test_snapshot_requires_age_and_ancestry(self):
        age = datetime.now(timezone.utc) - timedelta(days=8)
        old, new = "a"*40, "b"*40
        def results(date, relationship):
            return [json.dumps(x).encode() for x in [
                [{"sha": new, "commit": {"committer": {"date": date.isoformat()}}}],
                {"Version": "v0.0.0-20260108000000-" + new[:12], "Origin": {"Hash": new}},
                {"Origin": {"Hash": old}}, {"status": relationship}]]
        current = "v0.0.0-20260101000000-" + old[:12]
        with patch("releases.read_url", side_effect=results(age, "ahead")) as fetch:
            self.assertTrue(native_release(current, [])[0].endswith(new[:12]))
            self.assertIn("sha=main&until=", fetch.call_args_list[0].args[0])
        with patch("releases.read_url", side_effect=results(age, "diverged")):
            self.assertIsNone(native_release(current, [])[0])
        with patch("releases.read_url", side_effect=results(datetime.now(timezone.utc), "ahead")):
            with self.assertRaisesRegex(ValueError, "timestamp"):
                native_release(current, [])

    def test_clean_replay_and_absorbed_issue(self):
        for upstream, expected in [("start\nold\nend\nextra upstream lines\n", b"+new"), ("start\nnew\nend\n", b"")]:
            with self.subTest(upstream=upstream), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                for folder, body in [("old", "start\nold\nend\n"), ("new", upstream)]:
                    (root / folder).mkdir()
                    (root / folder / "sample.js").write_text(body)
                diff = root / "change.patch"
                diff.write_text("diff --git a/node_modules/p/sample.js b/node_modules/p/sample.js\n"
                                "--- a/node_modules/p/sample.js\n+++ b/node_modules/p/sample.js\n"
                                "@@ -1,3 +1,3 @@\n start\n-old\n+new\n end\n")
                _, patches, proofs = replay(root/"repo", "node_modules/p", root/"old", root/"new",
                                            [("fix", diff)], "baileys")
                self.assertTrue(expected in patches[0][1] if expected else patches[0][1] == b"")
                self.assertEqual(proofs, set())

    def test_overlapping_web_fix_requires_the_unpatched_registry_release(self):
        label = "whatsapp-web.js+1.0.0+003+addressbook.patch"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for version, content in (("old", "original"), ("new", "upstream implementation")):
                path = root / version / "src/Client.js"
                path.parent.mkdir(parents=True)
                path.write_text(content + "\n")
            patch_file = root / label
            patch_file.write_text("--- a/node_modules/p/src/Client.js\n+++ b/node_modules/p/src/Client.js\n"
                                  "@@ -1 +1 @@\n-original\n+local implementation\n")
            tree, _, proofs = replay(root/"repo", "node_modules/p", root/"old", root/"new",
                                     [(label, patch_file)], "whatsapp-web.js")
            self.assertEqual((tree/"src/Client.js").read_text(), "upstream implementation\n")
            self.assertEqual(proofs, {"addressbook"})
            lock = {"version": "1.2.3", "integrity": "sha512-fixture", "resolved": "fixture"}
            (root/"package-lock.json").write_text(json.dumps({"packages": {"node_modules/whatsapp-web.js": lock}}))
            with patch("qualification.npm_source") as fetch:
                stage = pristine_proof(root, root, "whatsapp-web.js", proofs)
            fetch.assert_called_once_with("whatsapp-web.js", "1.2.3", root/"transport-upstream", lock)
            self.assertLess(stage.index("rm -rf /app/node_modules/whatsapp-web.js"),
                            stage.index("COPY transport-upstream/ /app/node_modules/whatsapp-web.js/"))
            self.assertIn("--test-name-pattern='^address-book deletion'", stage)
            self.assertIn("grep -Fx '# pass 1'", stage)

    def test_coordinated_pointer_selection_checks_all_inputs_and_restores_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old, new, third = (root / n for n in ("old", "new", "third"))
            for target in (old, new, third):
                target.write_text(target.name)
            detached = root / "release.env"
            detached.write_text("original")
            (root / "previous-release.env").write_bytes(detached.read_bytes())
            link = root / "release.json"
            link.symlink_to(third)
            previous = {str(detached): None, str(link): str(old)}
            plan = {"links": {str(detached): str(new), str(link): str(new)}, "hash": "a"*64, "enabledReceipt": {}}
            with self.assertRaisesRegex(ValueError, "concurrent change"):
                coordinated.select(root, plan, previous)
            self.assertFalse(detached.is_symlink())
            link.unlink()
            link.symlink_to(old)
            with patch("coordinated.immutable") as receipt:
                coordinated.select(root, plan, previous)
                receipt.assert_called_once()
            self.assertEqual(detached.resolve(), new)
            self.assertEqual(link.resolve(), new)
            coordinated.select(root, plan, previous, reverse=True)
            self.assertFalse(detached.is_symlink())
            self.assertEqual(detached.read_text(), "original")
            self.assertEqual(link.resolve(), old)

    def test_authority_verification_requires_a_successful_wabp_result(self):
        for response in ({"ok": False, "service": "wabp"}, {"ok": True, "service": "gallery"}):
            with self.subTest(response=response), patch("coordinated.subprocess.check_output", return_value=json.dumps(response)):
                with self.assertRaisesRegex(ValueError, "WABP authority verification"):
                    coordinated.verify()

    def test_security_overlay_switch_and_restore_require_exact_recorded_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old, new = b"previous overlay\n", b"candidate overlay\n"
            (root / "previous-security-overlay.yaml").write_bytes(old)
            (root / "candidate-security-overlay.yaml").write_bytes(new)
            installed = root / "compose.security.yaml"
            installed.write_bytes(old)
            record = {"previous": coordinated.digest(old), "candidate": coordinated.digest(new)}
            original_lstat = Path.lstat

            def metadata(path):
                result = original_lstat(path)
                if path == installed:
                    return SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0, st_gid=0, st_size=result.st_size)
                return result

            with patch.object(coordinated, "SECURITY_OVERLAY", installed), patch.object(Path, "lstat", metadata):
                coordinated.select_security_overlay(root, record)
                self.assertEqual(installed.read_bytes(), new)
                coordinated.select_security_overlay(root, record, reverse=True)
                self.assertEqual(installed.read_bytes(), old)
                changed = b"x" * len(old)
                installed.write_bytes(changed)
                with self.assertRaisesRegex(ValueError, "concurrent change"):
                    coordinated.select_security_overlay(root, record)
                self.assertEqual(installed.read_bytes(), changed)

    def test_only_witnessed_conflicts_can_use_upstream(self):
        self.assertFalse(covered_conflicts("whatsmeow", "0001-topomare-protocol-and-contact-support.patch", {"client.go","group.go"}))
        self.assertEqual(covered_conflicts("whatsmeow", "0005-bounded-handler-queue.patch", {"client.go"}), {"handler-queue"})
        self.assertFalse(covered_conflicts("whatsmeow", "0005-bounded-handler-queue.patch", {"client.go", "group.go"}))
        self.assertTrue(covered_conflicts("whatsapp-web.js", "whatsapp-web.js+1.0.0+003+addressbook.patch", {"src/Client.js"}))
        self.assertFalse(covered_conflicts("whatsapp-web.js", "whatsapp-web.js+1.0.0+003+addressbook.patch", {"src/Client.js","src/Other.js"}))

    def test_native_overlay_preserves_the_application_stages(self):
        old = "FROM golang AS whatsmeow-daemon\nRUN go build\nFROM docker AS docker-cli\nFROM node AS app\n"
        new = old.replace("RUN go build", "RUN go test && go build") + NATIVE_EVIDENCE_COPY + "\n"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for candidate, paths, overlay in (
                    (new, "Dockerfile\nsrc/platform/transport/whatsmeow/go.mod", True),
                    (new + "RUN npm ci\n", "Dockerfile", False),
                    (new, "package-lock.json", False),
                    (new, "src/platform/transport/whatsmeow/new.ts", False)):
                with self.subTest(paths=paths, candidate=candidate), patch("qualification.command", side_effect=[paths, old]):
                    (root / "Dockerfile").write_text(candidate)
                    self.assertEqual(isolated_native_change(root, "base"), overlay)


if __name__ == "__main__":
    unittest.main()
