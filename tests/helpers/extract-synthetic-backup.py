#!/usr/bin/env python3
"""Test-only gzip/tar extraction; no production restore or ownership restoration.

The caller owns an empty private destination and is its sole writer. Validate the
complete bounded, hash-pinned archive before creating entries. Never use tar's
extract/extractall methods, follow links, or execute archive content.
"""
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tarfile

MAX_ARCHIVE_BYTES = 8 * 1024**2
MAX_TAR_BYTES = 32 * 1024**2
MAX_FILE_BYTES = 8 * 1024**2
MAX_MEMBERS = 2048


def require(value, message):
    if not value:
        raise ValueError(message)


def canonical(value):
    require(isinstance(value, str) and os.path.isabs(value) and
            os.path.normpath(value) == value, 'path must be absolute and normalized')
    result = Path(value)
    require(result.resolve() == result, 'path must not traverse a symlink')
    return result


def direct_regular(filename):
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    descriptor = os.open(filename, flags)
    try:
        info = os.fstat(descriptor)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                'archive must be a single-link regular file')
        require(0 < info.st_size <= MAX_ARCHIVE_BYTES, 'compressed archive exceeds bound')
        if os.name == 'posix':
            require(info.st_uid == os.getuid(), 'archive owner mismatch')
        with os.fdopen(descriptor, 'rb') as source:
            descriptor = None
            data = source.read(MAX_ARCHIVE_BYTES + 1)
        require(len(data) == info.st_size and len(data) <= MAX_ARCHIVE_BYTES,
                'archive changed size or exceeds bound')
        return data
    finally:
        if descriptor is not None:
            os.close(descriptor)


def extract(archive_path, destination_path, root, expected_sha256):
    require(re.fullmatch(r'backup-[A-Za-z0-9._-]{1,96}', root), 'invalid synthetic backup root')
    require(re.fullmatch(r'[0-9a-f]{64}', expected_sha256), 'invalid archive SHA-256')
    archive = canonical(archive_path)
    destination = canonical(destination_path)
    info = destination.lstat()
    require(stat.S_ISDIR(info.st_mode) and not list(destination.iterdir()),
            'destination must be an empty direct directory')
    if os.name == 'posix':
        require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700,
                'destination must be private and caller-owned')
    require(archive.name == root + '.tar.gz' and destination.parent in archive.parents,
            'archive must belong to the same synthetic fixture')
    compressed = direct_regular(archive)
    require(hashlib.sha256(compressed).hexdigest() == expected_sha256,
            'consumed archive digest mismatch')
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as source:
        raw = source.read(MAX_TAR_BYTES + 1)
    require(len(raw) <= MAX_TAR_BYTES and len(raw) % 512 == 0, 'invalid or excessive tar bytes')
    entries = {}
    total = 0
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:') as source:
        for member in source:
            name = member.name.rstrip('/') if member.isdir() else member.name
            require(0 < len(name) <= 1024 and '\\' not in name and
                    not any(ord(char) < 32 or ord(char) == 127 for char in name) and
                    not name.startswith('/') and ':' not in name and
                    all(part not in ('', '.', '..') for part in name.split('/')),
                    'unsafe archive path')
            require(name == root or name.startswith(root + '/'), 'unexpected backup root')
            require(name not in entries and len(entries) < MAX_MEMBERS,
                    'duplicate or excessive archive entries')
            require(member.isdir() or member.isreg(), 'links and special entries are forbidden')
            require(member.sparse is None and not member.linkname,
                    'sparse or linked entries are forbidden')
            require(set(member.pax_headers) <= {'path', 'mtime', 'atime', 'ctime'},
                    'unsupported extended archive metadata')
            require(0 <= member.mode <= 0o777, 'special permission bits are forbidden')
            require(0 <= member.size <= MAX_FILE_BYTES and
                    (not member.isdir() or member.size == 0), 'invalid entry size')
            total += member.size
            require(total <= MAX_TAR_BYTES and member.offset_data + member.size <= len(raw),
                    'truncated or excessive entry data')
            entries[name] = member
            source.members.clear()
        require(len(raw) - source.offset >= 1024 and not any(raw[source.offset:]),
                'missing tar terminator or trailing archive data')
    require(root in entries and entries[root].isdir(), 'missing backup root directory')
    require(root + '/manifest.json' in entries and entries[root + '/manifest.json'].isreg(),
            'missing regular backup manifest')
    for name in entries:
        for parent in PurePosixPath(name).parents:
            if str(parent) != '.':
                require(str(parent) in entries and entries[str(parent)].isdir(),
                        'entry beneath missing or non-directory parent')
    # No writes precede full validation. Parents remain private until completion.
    directories = sorted((name for name, member in entries.items() if member.isdir()),
                         key=lambda name: name.count('/'))
    for name in directories:
        (destination / name).mkdir(mode=0o700)
    file_count = 0
    for name, member in entries.items():
        if not member.isreg():
            continue
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
        descriptor = os.open(destination / name, flags, 0o600)
        with os.fdopen(descriptor, 'wb') as output:
            data = raw[member.offset_data:member.offset_data + member.size]
            require(output.write(data) == member.size, 'incomplete extracted file write')
        os.chmod(destination / name, member.mode)
        info = (destination / name).lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size == member.size,
                'extracted file type, link or size mismatch')
        if os.name == 'posix':
            require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == member.mode,
                    'extracted file owner or mode mismatch')
        require(hashlib.sha256((destination / name).read_bytes()).digest() ==
                hashlib.sha256(data).digest(), 'extracted file digest mismatch')
        file_count += 1
    for name in reversed(directories):
        os.chmod(destination / name, entries[name].mode)
        if os.name == 'posix':
            info = (destination / name).lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and
                    stat.S_IMODE(info.st_mode) == entries[name].mode,
                    'extracted directory owner or mode mismatch')
    return {'archiveSha256': expected_sha256, 'files': file_count, 'members': len(entries),
            'posixModesVerified': os.name == 'posix'}


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 5, 'expected archive, destination, root and archive SHA-256')
        print(json.dumps(extract(*sys.argv[1:])))
    except (OSError, ValueError, EOFError, tarfile.TarError) as error:
        print('Synthetic backup extraction rejected: ' + str(error)[:512], file=sys.stderr)
        sys.exit(1)
