#!/usr/bin/env node
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { invariant, sha256, validateProductionExpectations, MAX_EXPECTATIONS_BYTES, MAX_ARCHIVE_BYTES } from './production-archive-contract.mjs';

export async function stageProductionArchive(archiveInput, expectationsInput, expectationsPin, artifactRoot) {
  invariant(/^[a-f0-9]{64}$/u.test(expectationsPin), 'An independent expectations SHA-256 is required');
  invariant(await realpath(artifactRoot) === artifactRoot, 'Artifact root must be canonical');
  const rootMetadata = await lstat(artifactRoot);
  invariant(rootMetadata.isDirectory() && rootMetadata.uid === process.getuid() && (rootMetadata.mode & 0o777) === 0o700,
    'Artifact root must be private and owned by this operator');
  const expectationHandle = await open(expectationsInput, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let expected;
  try {
    const before = await assertPrivateInput(expectationHandle, MAX_EXPECTATIONS_BYTES);
    const buffer = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await expectationHandle.read(buffer, count, buffer.length - count, null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    const after = await expectationHandle.stat();
    invariant(count === before.size && before.size === after.size && before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs, 'Production expectations changed during bounded read');
    const bytes = buffer.subarray(0, count);
    invariant(sha256(bytes) === expectationsPin, 'Production expectations do not match independent SHA-256');
    expected = validateProductionExpectations(JSON.parse(bytes));
    await writeFile(path.join(artifactRoot, 'source-expectations.json'), bytes, { flag: 'wx', mode: 0o600 });
  } finally { await expectationHandle.close(); }
  const input = await open(archiveInput, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const outputPath = path.join(artifactRoot, `${expected.archive.backupId}.tar.gz`);
  try {
    const before = await assertPrivateInput(input, MAX_ARCHIVE_BYTES);
    const output = await open(outputPath, 'wx', 0o600);
    const digest = createHash('sha256');
    let copied = 0;
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        copied += bytesRead;
        invariant(copied <= before.size, 'Production archive changed during private copy');
        const chunk = buffer.subarray(0, bytesRead);
        digest.update(chunk);
        let offset = 0;
        while (offset < chunk.length) offset += (await output.write(chunk, offset)).bytesWritten;
      }
      const after = await input.stat();
      invariant(copied === before.size && before.size === after.size && before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs && digest.digest('hex') === expected.archive.sha256,
      'Production archive does not match the independently pinned stable input');
      await output.sync();
    } finally { await output.close(); }
  } finally { await input.close(); }
  await writeFile(`${outputPath}.sha256`, `${expected.archive.sha256}  ${path.basename(outputPath)}\n`, { flag: 'wx', mode: 0o600 });
  return outputPath;
}

async function assertPrivateInput(handle, limit) {
  const metadata = await handle.stat();
  invariant(metadata.isFile() && metadata.nlink === 1 && metadata.size > 0 && metadata.size <= limit &&
    (metadata.mode & 0o077) === 0 && metadata.uid === process.getuid(), 'Input must be a bounded private file owned by this operator');
  return metadata;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [archive, expectations, pin, root, ...extra] = process.argv.slice(2);
    invariant(archive && expectations && pin && root && extra.length === 0, 'Production input arguments are required');
    const copiedArchive = await stageProductionArchive(archive, expectations, pin, root);
    const verification = spawnSync(process.execPath, [fileURLToPath(new URL('./verify-backup.mjs', import.meta.url)),
      copiedArchive, path.join(root, 'extracted'), path.join(root, 'source-expectations.json'), pin],
    { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 1024 * 1024 });
    invariant(verification.status === 0, 'Production archive verification failed');
    const pinned = validateProductionExpectations(JSON.parse(await readFile(path.join(root, 'source-expectations.json'))));
    process.stdout.write(`${pinned.provenance.cutoverId}\n`);
  } catch {
    process.stderr.write('Production archive input rejected; private inputs were not printed.\n');
    process.exitCode = 1;
  }
}
