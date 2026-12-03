"""Exercise the coordinated command with synthetic files and mocked host boundaries."""

import argparse
from contextlib import ExitStack, redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import stat
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


SOURCE = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("image_manifest", SOURCE / "ops/release/image_manifest.py")
manifest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manifest)


class CoordinatedBackupTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="wabp-coordinated-unit-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.env_root = self.root / "runtime-bindings"
        self.receipt_root = self.root / "receipts"
        self.env_root.mkdir()
        self.receipt_root.mkdir()
        for name in manifest.COMPOSE_FILES:
            (self.root / name).write_text("services: {}\n", encoding="utf-8")
        self.args = argparse.Namespace(
            mode="production", reason="synthetic-capture", repo_root=self.root,
            env_root=self.env_root, receipt_root=self.receipt_root,
            manifest=self.root / "manifest.json", manifest_sha256="sha256:" + "a" * 64,
            coordinated_release_digest="sha256:" + "b" * 64, security_overlay=None,
        )
        self.archive_result = {
            "archivePath": "/app/backups/backup-synthetic.tar.gz",
            "checksumPath": "/app/backups/backup-synthetic.tar.gz.sha256",
            "archiveSha256": "c" * 64, "pruned": [],
        }
        self.authorities = [{"service": "postgres", "containerId": "d" * 64},
                            {"service": "redis", "containerId": "e" * 64}]
        self.events = []
        self.command = None
        self.inspections = 0
        self.preflight_failure = False
        self.backup_failure = False
        self.authority_drift = False
        self.writer_failure = False
        self.viewer_unit = self.root / "topomare-wabp-web-viewer.service"

    def invoke(self):
        real_lstat = Path.lstat

        def metadata(path, *args, **kwargs):
            if path == self.env_root or path == self.receipt_root:
                return SimpleNamespace(st_mode=stat.S_IFDIR | 0o700,
                                       st_uid=62003 if path == self.env_root else 0)
            return real_lstat(path, *args, **kwargs)

        def stop(command, *_):
            if command[0] == "systemctl":
                self.assertEqual(command, ["systemctl", "stop", self.viewer_unit.name])
                self.events.append("stop viewer")
                return
            self.events.append("stop")
            self.assertEqual(command[-7:], ["stop", "--timeout", "90", "bot", "operator-console", "whatsapp-web-runtime", "worker"])
            if self.writer_failure:
                raise manifest.ManifestError("synthetic writer stop failure")

        def inspect(*_):
            self.inspections += 1
            self.events.append("inspect")
            if self.preflight_failure:
                raise manifest.ManifestError("synthetic running writer refusal")
            if self.authority_drift and self.inspections == 2:
                return []
            return self.authorities

        def backup(command, **_):
            self.events.append("backup")
            self.command = command
            self.assertEqual([e for e in self.events if e != "stop viewer"], ["stop", "inspect", "backup"])
            if self.backup_failure:
                raise manifest.ManifestError("synthetic official backup failure")
            return json.dumps(self.archive_result)

        with ExitStack() as stack:
            def replace(name, value, **kwargs):
                return stack.enter_context(patch.object(manifest, name, value, **kwargs))
            replace("WEB_VIEWER_UNIT", self.viewer_unit)
            replace("PRODUCTION_RUNTIME_CONFIG_ROOT", self.env_root)
            replace("PRODUCTION_BACKUP_RECEIPT_ROOT", self.receipt_root)
            replace("PRODUCTION_BACKUP_ARTIFACT_ROOT", self.root / "archives")
            replace("fcntl", SimpleNamespace(LOCK_EX=1, LOCK_NB=2, LOCK_UN=4, flock=Mock()))
            stack.enter_context(patch.object(Path, "lstat", metadata))
            stack.enter_context(patch.object(manifest.os, "geteuid", return_value=0, create=True))
            stack.enter_context(patch.object(manifest.os, "open", return_value=123))
            stack.enter_context(patch.object(manifest.os, "fstat", return_value=SimpleNamespace(
                st_mode=stat.S_IFREG | 0o600, st_nlink=1, st_uid=0)))
            closed = stack.enter_context(patch.object(manifest.os, "close"))
            stack.enter_context(patch.object(manifest.subprocess, "run", side_effect=AssertionError("no host commands")))
            replace("verify_manifest", Mock(return_value=(
                {"mode": "production", "sourceCommit": "f" * 40}, self.args.manifest_sha256,
                {"BACKUP_RETENTION_COUNT": "1"})))
            replace("validate_security_overlay", Mock(return_value=None))
            replace("run_or_fail", stop)
            replace("inspect_quiesced_wabp_authorities", inspect)
            replace("run_checked", backup)
            artifacts = replace("safe_production_backup_artifact", Mock())
            receipt = replace("write_new_manifest", Mock())
            output = io.StringIO()
            try:
                with redirect_stdout(output):
                    manifest.coordinated_backup_command(self.args)
            finally:
                closed.assert_called_once_with(123)
                self.assertEqual(manifest.fcntl.flock.call_args.args, (123, 4))
                self.receipt_count = receipt.call_count
                self.artifact_count = artifacts.call_count
            return json.loads(output.getvalue())

    def test_no_prune_override_is_capture_local_after_writer_quiescence(self):
        result = self.invoke()
        self.assertEqual(self.events, ["stop", "inspect", "backup", "inspect"])
        start = self.command.index("run")
        self.assertEqual(self.command[start:], [
            "run", "--rm", "--no-deps", "--pull", "never", "-T",
            "--env", "BACKUP_RETENTION_COUNT=0", "backup", "npm", "run", "--silent", "backup",
            "--", "--reason=synthetic-capture",
        ])
        self.assertTrue(result["writersRemainStopped"])
        self.assertEqual(self.receipt_count, 1)
        self.assertEqual(self.artifact_count, 2)

    def test_separate_viewer_is_stopped_before_the_proof_and_stays_stopped(self):
        self.viewer_unit.touch()
        self.assertTrue(self.invoke()["writersRemainStopped"])
        self.assertEqual(self.events, ["stop", "stop viewer", "inspect", "backup", "inspect"])

    def test_writer_stop_failure_or_unquiesced_authority_prevents_capture(self):
        for failure in ("writer_failure", "preflight_failure"):
            with self.subTest(failure=failure):
                setattr(self, failure, True)
                with self.assertRaises(manifest.ManifestError):
                    self.invoke()
                self.assertIsNone(self.command)
                self.assertNotIn("backup", self.events)
                self.assertEqual(self.receipt_count, 0)
                setattr(self, failure, False)
                self.events.clear()

    def test_failed_backup_never_restarts_writers_or_creates_receipt(self):
        self.backup_failure = True
        with self.assertRaisesRegex(manifest.ManifestError, "official backup failure"):
            self.invoke()
        self.assertEqual(self.events, ["stop", "inspect", "backup"])
        self.assertEqual(self.receipt_count, 0)

    def test_reported_pruning_or_missing_field_cannot_receive_success_receipt(self):
        for result in ({**self.archive_result, "pruned": ["old.tar.gz"]},
                       {key: value for key, value in self.archive_result.items() if key != "pruned"}):
            with self.subTest(result=result):
                self.archive_result = result
                with self.assertRaisesRegex(manifest.ManifestError, "no pruned archives"):
                    self.invoke()
                self.assertEqual(self.receipt_count, 0)
                self.assertEqual(self.artifact_count, 0)
                self.events.clear()

    def test_authority_identity_drift_refuses_receipt_without_restarting_writers(self):
        self.authority_drift = True
        with self.assertRaisesRegex(manifest.ManifestError, "identity changed"):
            self.invoke()
        self.assertEqual(self.events, ["stop", "inspect", "backup", "inspect"])
        self.assertEqual(self.receipt_count, 0)


if __name__ == "__main__":
    unittest.main()
