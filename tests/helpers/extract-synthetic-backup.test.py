"""Temporary synthetic files only: no database, network, npm or browser calls."""
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

HELPER = Path(__file__).with_name('extract-synthetic-backup.py').resolve()
SPEC = importlib.util.spec_from_file_location('synthetic_extractor', HELPER)
extractor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(extractor)
ROOT = 'backup-2026-09-09T00-00-00-000Z'


def member(name, data=b'', mode=0o640, kind=tarfile.REGTYPE, link=''):
    entry = tarfile.TarInfo(name)
    entry.type = kind
    entry.mode = mode
    entry.size = len(data)
    entry.linkname = link
    return entry, data


def fixture_entries():
    return [member(ROOT, mode=0o750, kind=tarfile.DIRTYPE),
            member(ROOT + '/manifest.json', b'{"synthetic":true}\n'),
            member(ROOT + '/media', mode=0o750, kind=tarfile.DIRTYPE),
            member(ROOT + '/media/image.bin', b'\x00synthetic\xff\n', mode=0o640)]


def tar_bytes(entries, format=tarfile.GNU_FORMAT):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w', format=format) as archive:
        for entry, data in entries:
            archive.addfile(entry, io.BytesIO(data))
    return output.getvalue()


class ExtractionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='wabp-synthetic-extractor-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.destination = self.root / 'extract'
        self.destination.mkdir(mode=0o700)
        self.archive = self.root / (ROOT + '.tar.gz')

    def write_archive(self, entries=None, raw=None, format=tarfile.GNU_FORMAT):
        data = gzip.compress(raw if raw is not None else tar_bytes(entries or fixture_entries(), format))
        self.archive.write_bytes(data)
        return hashlib.sha256(data).hexdigest()

    def run_extract(self, digest):
        return extractor.extract(str(self.archive), str(self.destination), ROOT, digest)

    def rejected(self, entries=None, raw=None, pattern=None):
        digest = self.write_archive(entries, raw)
        with self.assertRaisesRegex((ValueError, tarfile.TarError), pattern or '.'):
            self.run_extract(digest)
        self.assertEqual(list(self.destination.iterdir()), [])

    def test_cli_roundtrip_bytes_manifest_and_hash(self):
        digest = self.write_archive()
        result = subprocess.run([sys.executable, '-I', '-B', '-S', str(HELPER),
                                 str(self.archive), str(self.destination), ROOT, digest],
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'archiveSha256': digest, 'files': 2,
                         'members': 4, 'posixModesVerified': os.name == 'posix'})
        self.assertEqual((self.destination / ROOT / 'media/image.bin').read_bytes(), b'\x00synthetic\xff\n')

    @unittest.skipUnless(os.name == 'posix', 'actual POSIX mode/owner semantics required')
    def test_actual_posix_modes_are_preserved(self):
        self.run_extract(self.write_archive())
        for suffix, mode in [('', 0o750), ('/media', 0o750), ('/media/image.bin', 0o640)]:
            info = (self.destination / (ROOT + suffix)).lstat()
            self.assertEqual(stat.S_IMODE(info.st_mode), mode)
            self.assertEqual(info.st_uid, os.getuid())

    def test_wrong_consumed_archive_digest_before_writes(self):
        self.write_archive()
        with self.assertRaisesRegex(ValueError, 'digest mismatch'):
            self.run_extract('0' * 64)
        self.assertEqual(list(self.destination.iterdir()), [])

    def test_traversal_absolute_backslash_and_wrong_root(self):
        for name in [ROOT + '/../escape', '/' + ROOT + '/escape', ROOT + '/a\\b',
                     ROOT + '//empty', ROOT + '/./dot', ROOT + '/C:stream', 'foreign/item']:
            with self.subTest(name=name):
                self.rejected(fixture_entries() + [member(name)])

    def test_symlink_hardlink_fifo_and_devices_are_rejected(self):
        for kind in [tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE,
                     tarfile.CHRTYPE, tarfile.BLKTYPE, tarfile.GNUTYPE_SPARSE]:
            with self.subTest(kind=kind):
                self.rejected(fixture_entries() + [member(ROOT + '/special', kind=kind, link='manifest.json')])

    def test_duplicate_and_missing_or_file_parent(self):
        for extra in [member(ROOT + '/manifest.json'), member(ROOT + '/absent/item'),
                      member(ROOT + '/manifest.json/item')]:
            with self.subTest(name=extra[0].name):
                self.rejected(fixture_entries() + [extra])

    def test_setuid_setgid_sticky_bits_are_rejected(self):
        for mode in [0o4640, 0o2640, 0o1640]:
            with self.subTest(mode=mode):
                self.rejected(fixture_entries() + [member(ROOT + '/special-mode', mode=mode)], pattern='permission')

    def test_long_gnu_and_pax_paths_preserve_data(self):
        long_name = ROOT + '/media/' + 'x' * 140
        for format in [tarfile.GNU_FORMAT, tarfile.PAX_FORMAT]:
            with self.subTest(format=format):
                separate = self.root / ('extract-' + str(format))
                separate.mkdir(mode=0o700)
                digest = self.write_archive(fixture_entries() + [member(long_name, b'long-path')], format=format)
                extractor.extract(str(self.archive), str(separate), ROOT, digest)
                self.assertEqual((separate / long_name).read_bytes(), b'long-path')

    def test_unsupported_pax_metadata_is_rejected(self):
        entries = fixture_entries()
        entries[1][0].pax_headers = {'SCHILY.xattr.user.synthetic': 'ignored-is-not-acceptable'}
        digest = self.write_archive(entries, format=tarfile.PAX_FORMAT)
        with self.assertRaisesRegex(ValueError, 'metadata'):
            self.run_extract(digest)
        self.assertEqual(list(self.destination.iterdir()), [])

    def test_trailing_second_archive_and_missing_terminator(self):
        raw = tar_bytes(fixture_entries())
        self.rejected(raw=raw + raw, pattern='trailing')
        last = fixture_entries()[-1]
        with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
            item = archive.getmember(last[0].name)
            end = item.offset_data + ((item.size + 511) // 512) * 512
        self.rejected(raw=raw[:end], pattern='terminator')

    def test_compressed_decompressed_member_and_file_bounds(self):
        digest = self.write_archive()
        for setting, limit in [('MAX_ARCHIVE_BYTES', 1), ('MAX_TAR_BYTES', 512),
                               ('MAX_MEMBERS', 2), ('MAX_FILE_BYTES', 2)]:
            with self.subTest(setting=setting), mock.patch.object(extractor, setting, limit):
                with self.assertRaises(ValueError):
                    self.run_extract(digest)
                self.assertEqual(list(self.destination.iterdir()), [])

    def test_corrupt_gzip_and_truncated_tar_fail_before_writes(self):
        self.archive.write_bytes(b'not gzip')
        with self.assertRaises(OSError):
            self.run_extract(hashlib.sha256(b'not gzip').hexdigest())
        self.assertEqual(list(self.destination.iterdir()), [])
        self.rejected(raw=tar_bytes(fixture_entries())[:1025])

    def test_no_clobber_nonempty_target(self):
        existing = self.destination / 'keep'
        existing.write_bytes(b'unchanged')
        with self.assertRaisesRegex(ValueError, 'empty'):
            self.run_extract(self.write_archive())
        self.assertEqual(existing.read_bytes(), b'unchanged')

    def test_noncanonical_or_foreign_archive_is_rejected(self):
        digest = self.write_archive()
        with self.assertRaisesRegex(ValueError, 'absolute'):
            extractor.extract(str(self.archive), 'relative-target', ROOT, digest)
        with tempfile.TemporaryDirectory(prefix='wabp-foreign-') as foreign:
            other = Path(foreign).resolve() / self.archive.name
            other.write_bytes(self.archive.read_bytes())
            with self.assertRaisesRegex(ValueError, 'same synthetic fixture'):
                extractor.extract(str(other), str(self.destination), ROOT, digest)

    @unittest.skipUnless(os.name == 'posix', 'actual POSIX symlink/FIFO/private-mode semantics required')
    def test_posix_symlink_fifo_hardlink_and_public_target_refused(self):
        digest = self.write_archive()
        actual = self.root / 'actual.tar.gz'
        self.archive.rename(actual)
        self.archive.symlink_to(actual)
        with self.assertRaisesRegex(ValueError, 'symlink'):
            self.run_extract(digest)
        self.archive.unlink()
        os.mkfifo(self.archive, 0o600)
        with self.assertRaisesRegex(ValueError, 'regular'):
            self.run_extract(digest)
        self.archive.unlink()
        os.link(actual, self.archive)
        with self.assertRaisesRegex(ValueError, 'single-link'):
            self.run_extract(digest)
        self.archive.unlink()
        actual.rename(self.archive)
        self.destination.chmod(0o755)
        with self.assertRaisesRegex(ValueError, 'private'):
            self.run_extract(digest)
        self.destination.chmod(0o700)


if __name__ == '__main__':
    unittest.main(verbosity=2)
