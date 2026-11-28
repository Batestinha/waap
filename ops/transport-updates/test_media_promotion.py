import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import coordinated

spec = importlib.util.spec_from_file_location("activate_host", Path(__file__).with_name("activate-host.py"))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


class MediaPromotion(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        for name, value in (("RECEIPTS", root), ("RUNTIME_ENV", root / "runtime.env")):
            replacement = patch.object(host, name, value)
            replacement.start()
            self.addCleanup(replacement.stop)
        host.RUNTIME_ENV.write_text("WABP_WEB_MEDIA_ROLLOUT=fixtures\n")
        self.sha, self.fixture = "a" * 40, "b" * 64
        images = {"application": "repo@sha256:" + "c" * 64, "console": "repo@sha256:" + "c" * 64}
        self.request = {"kind": "web-media-public", "revision": self.sha, "images": images,
                        "baseImages": images.copy(), "qualifiedFixtureRelease": self.fixture}
        self.folder = root / coordinated.release_id({"revision": self.sha})
        self.folder.mkdir()
        (self.folder / "deployment.json").write_text(json.dumps({
            "status": "active", "plan": {"hash": self.fixture}, "compatibilityVerified": {"fixtureAccounts": 2}}))
        self.proof = self.folder / "media-qualification.json"
        self.proof.write_text(json.dumps({"source": self.sha, "releaseSetSha256": self.fixture,
                                          "images": images, "status": "passed"}))
        self.request["qualificationSha256"] = hashlib.sha256(self.proof.read_bytes()).hexdigest()

    def check(self):
        original_stat = Path.stat

        def fixture_stat(path, *args, **kwargs):
            meta = original_stat(path, *args, **kwargs)
            if path != self.proof:
                return meta
            fields = list(meta)
            fields[4] = 0
            return os.stat_result(fields)

        with patch.object(Path, "stat", fixture_stat):
            host.check_media_qualification(self.request, "sha256:" + self.fixture)

    def test_public_release_binds_the_exact_passed_fixture(self):
        self.assertEqual(coordinated.release_id(self.request), "wabp-web-public-" + self.sha[:12])
        self.check()
        self.proof.write_text(self.proof.read_text().replace("passed", "pending"))
        with self.assertRaisesRegex(RuntimeError, "receipt changed"):
            self.check()
        self.request["qualificationSha256"] = hashlib.sha256(self.proof.read_bytes()).hexdigest()
        with self.assertRaisesRegex(RuntimeError, "does not cover"):
            self.check()

    def test_a_changed_image_cannot_be_promoted_as_configuration(self):
        self.request["baseImages"]["application"] = "another-image"
        with self.assertRaisesRegex(RuntimeError, "fixture image pair"):
            self.check()

    def test_another_compose_change_is_rejected(self):
        new, old = self.folder / "new.json", self.folder / "old.json"
        for path, value in ((new, "public"), (old, "fixtures")):
            path.write_text(json.dumps({"compose": {"modelSha256": value}}))
        with patch.object(host, "manifest_environment", return_value={}), patch.object(host, "output") as output:
            output.return_value = json.dumps(["public", "fixtures"])
            host.check_public_model(self.folder, old, new)
            output.return_value = json.dumps(["public", "changed-elsewhere"])
            with self.assertRaisesRegex(RuntimeError, "changed more"):
                host.check_public_model(self.folder, old, new)
