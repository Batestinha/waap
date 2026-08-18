import assert from 'node:assert/strict';
import { chmod, link, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyVerifiedBackupEntryModes,
  captureBackupEntryMode,
  normalizeBackupEntryMode
} from '../lib/backup-entry-mode-contract.mjs';

test('restores exact regular-file and directory modes from a restrictive extraction', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wabp-backup-modes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'paths', 'media');
  const file = path.join(directory, 'image.jpg');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(file, 'image-bytes', { mode: 0o600 });
  await chmod(path.join(root, 'paths'), 0o700);
  await chmod(directory, 0o700);
  await chmod(file, 0o600);

  await applyVerifiedBackupEntryModes(root, [
    { path: 'paths', type: 'directory', mode: 0o750 },
    { path: 'paths/media', type: 'directory', mode: 0o710 },
    { path: 'paths/media/image.jpg', type: 'file', mode: 0o640 }
  ]);

  assert.equal((await lstat(path.join(root, 'paths'))).mode & 0o777, 0o750);
  assert.equal((await lstat(directory)).mode & 0o777, 0o710);
  assert.equal((await lstat(file)).mode & 0o777, 0o640);
});

test('rejects invalid or special modes and link-based replacement', async (t) => {
  assert.equal(normalizeBackupEntryMode(0o640), 0o640);
  assert.throws(() => normalizeBackupEntryMode('0640'), /integer between 0 and 0777/u);
  assert.throws(() => normalizeBackupEntryMode(0o1000), /integer between 0 and 0777/u);
  assert.throws(() => captureBackupEntryMode({ mode: 0o104640 }), /special permission bits/u);

  const root = await mkdtemp(path.join(os.tmpdir(), 'wabp-backup-mode-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = path.join(root, 'outside');
  await writeFile(outside, 'outside', { mode: 0o600 });
  await symlink(outside, path.join(root, 'linked'));
  await assert.rejects(
    applyVerifiedBackupEntryModes(root, [{ path: 'linked', type: 'file', mode: 0o640 }]),
    /ELOOP|type changed/u
  );

  const hardlink = path.join(root, 'hardlink');
  await link(outside, hardlink);
  await assert.rejects(
    applyVerifiedBackupEntryModes(root, [{ path: 'hardlink', type: 'file', mode: 0o640 }]),
    /exactly one link/u
  );
});
