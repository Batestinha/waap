import assert from 'node:assert/strict';
import { mkdtemp, lstat, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import {
  handoffExistingHostEvidenceFile,
  writeHostOwnedEvidenceFile
} from '../../ops/wabp-backup-restore-rehearsal/scripts/host-evidence-file.mjs';

test('creates and hands off only exact mode-0600 evidence to the artifact-root owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wabp-host-evidence-'));
  const owner = { evidenceRoot: root, hostUid: process.getuid(), hostGid: process.getgid() };
  try {
    const createdPath = join(root, 'created.json');
    await writeHostOwnedEvidenceFile(createdPath, '{"created":true}\n', owner);
    assertEvidence(await lstat(createdPath), owner);

    const existingPath = join(root, 'existing.tar.gz');
    await writeFile(existingPath, 'archive', { mode: 0o644 });
    await handoffExistingHostEvidenceFile(existingPath, owner);
    assertEvidence(await lstat(existingPath), owner);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects owner drift, symlinks, and paths outside the exact artifact root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wabp-host-evidence-'));
  const owner = { evidenceRoot: root, hostUid: process.getuid(), hostGid: process.getgid() };
  try {
    await assert.rejects(
      writeHostOwnedEvidenceFile(join(root, 'owner-drift.json'), '{}\n', {
        ...owner,
        hostUid: process.getuid() + 1
      }),
      /artifact-root owner/u
    );
    const target = join(root, 'target');
    const link = join(root, 'link');
    await writeFile(target, 'target', { mode: 0o600 });
    await symlink(target, link);
    await assert.rejects(
      handoffExistingHostEvidenceFile(link, owner),
      /regular, non-linked file/u
    );
    await assert.rejects(
      writeHostOwnedEvidenceFile(join(root, 'nested', 'escape.json'), '{}\n', owner),
      /direct artifact-root child/u
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function assertEvidence(metadata, owner) {
  assert.equal(metadata.isFile(), true);
  assert.equal(metadata.nlink, 1);
  assert.equal(metadata.uid, owner.hostUid);
  assert.equal(metadata.gid, owner.hostGid);
  assert.equal(metadata.mode & 0o777, 0o600);
}
