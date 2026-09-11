#!/usr/bin/env python3
"""Two-pass, bounded extraction. Never follows archive links or restores ownership."""
import hashlib
import os
import pathlib
import shutil
import sys
import tarfile

MAX_FILES = 250_001
MAX_BYTES = 128 * 1024**3


def require(value, message):
    if not value:
        raise ValueError(message)


def relative(value):
    require(isinstance(value, str) and 0 < len(value) <= 1024 and
            not any(ord(char) < 32 or ord(char) == 127 for char in value) and
            '\\' not in value and not value.startswith('/') and
            all(part not in ('', '.', '..') for part in value.split('/')),
            'unsafe archive path')
    return value


def extract(archive, destination, root, manifest_sha, *, quarantined_symlinks=None):
    # Actual migration may retain explicitly pinned Chromium IPC links in a
    # separate private receipt instead of activating stale host socket/locks.
    # Ordinary callers retain the unchanged reject-unsafe-links behavior.
    quarantine = dict(quarantined_symlinks or {})
    for name, target in quarantine.items():
        relative(name)
        require(name.startswith(root + '/paths/app/data/wwebjs_auth/') and
                pathlib.PurePosixPath(name).name.split('.stale-', 1)[0] in
                ('SingletonCookie', 'SingletonLock', 'SingletonSocket') and
                isinstance(target, str) and target and len(target) <= 1024 and
                not any(ord(c) < 32 or ord(c) == 127 for c in target),
                'quarantine is restricted to exact Chromium IPC symlinks')
    destination = pathlib.Path(destination)
    require(destination.is_dir() and not destination.is_symlink() and
            str(destination.resolve()) == str(destination) and not list(destination.iterdir()),
            'extraction requires an empty canonical private directory')
    require(destination.stat().st_mode & 0o077 == 0, 'extraction directory is not private')
    entries = {}
    total = 0
    manifest_found = False
    # getmembers() would allocate an unbounded header list before applying limits.
    with tarfile.open(archive, 'r|gz') as source:
        for member in source:
            name = relative(member.name.rstrip('/') if member.isdir() else member.name)
            require(name == root or name.startswith(root + '/'), 'unexpected backup root')
            require(name not in entries and len(entries) < MAX_FILES, 'duplicate or excessive archive entries')
            require(member.isdir() or member.isfile() or member.issym(), 'unsupported archive entry type')
            require(member.size >= 0, 'negative archive size')
            total += member.size
            require(total <= MAX_BYTES, 'archive exceeds extracted byte bound')
            if name in quarantine:
                require(member.issym() and member.linkname == quarantine[name],
                        'quarantined IPC link differs from the pinned manifest')
            elif member.issym():
                target = member.linkname
                require(target and len(target) <= 1024 and '\\' not in target and
                        not target.startswith('/') and not any(ord(c) < 32 or ord(c) == 127 for c in target),
                        'unsafe archive symlink')
                resolved = os.path.normpath(os.path.join(os.path.dirname(name), target))
                require(resolved == root or resolved.startswith(root + '/'), 'escaping archive symlink')
            if name == root + '/manifest.json':
                require(member.isfile() and member.size <= 16 * 1024**2, 'invalid manifest member')
                digest = hashlib.sha256(source.extractfile(member).read()).hexdigest()
                require(digest == manifest_sha, 'manifest does not match independent pin')
                manifest_found = True
            entries[name] = member
            source.members.clear()
    require(manifest_found and root in entries and entries[root].isdir(), 'missing manifest or backup root')
    require(set(quarantine).issubset(entries), 'missing quarantined IPC link')
    for name in entries:
        for parent in pathlib.PurePosixPath(name).parents:
            if str(parent) == '.':
                continue
            require(str(parent) in entries and entries[str(parent)].isdir(), 'member beneath missing or non-directory parent')
    require(shutil.disk_usage(destination).free >= total + 64 * 1024**2, 'insufficient extraction capacity')
    for name, member in sorted(entries.items(), key=lambda item: item[0].count('/')):
        if member.isdir():
            (destination / name).mkdir(mode=0o700)
    with tarfile.open(archive, 'r|gz') as source:
        for member in source:
            name = member.name.rstrip('/') if member.isdir() else member.name
            expected = entries.get(name)
            require(expected is not None and (member.type, member.size, member.linkname) ==
                    (expected.type, expected.size, expected.linkname), 'archive changed between passes')
            if member.isfile():
                descriptor = os.open(destination / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                with os.fdopen(descriptor, 'wb') as output, source.extractfile(member) as stream:
                    shutil.copyfileobj(stream, output, 1024 * 1024)
                    output.flush()
                    os.fsync(output.fileno())
            source.members.clear()
    # Links are created last; neither regular extraction nor chmod traverses them.
    for name, member in entries.items():
        if member.issym() and name not in quarantine:
            os.symlink(member.linkname, destination / name)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 5, 'usage: extract-production-archive.py archive target root manifest-sha256')
        extract(*sys.argv[1:])
    except (ValueError, OSError, tarfile.TarError):
        # Archive member names and contents may contain private source identities.
        print('Production archive extraction rejected; no Docker resources were touched.', file=sys.stderr)
        sys.exit(1)
