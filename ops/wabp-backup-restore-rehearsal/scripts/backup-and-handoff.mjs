#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { handoffExistingHostEvidenceFile, writeHostOwnedEvidenceFile } from './host-evidence-file.mjs';
import { withNativeBackupCredentialFixture } from './native-credential-fixture.mjs';

const runBackup = (env) => spawnSync(
  process.execPath,
  ['/app/scripts/backup.mjs', '--reason=wabp-disposable-restore-rehearsal'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }
);
const native = process.env.WABP_REHEARSAL_MODE === 'fixture'
  ? await withNativeBackupCredentialFixture(runBackup) : null;
const result = native?.result ?? runBackup(process.env);
if (result.error) throw result.error;
if (result.stderr) process.stderr.write(result.stderr);
if (result.status !== 0) process.exit(result.status ?? 1);

const output = JSON.parse(result.stdout);
const archivePath = requiredPath(output.archivePath, 'archivePath');
const checksumPath = requiredPath(output.checksumPath, 'checksumPath');
if (
  dirname(archivePath) !== '/rehearsal-output' ||
  !/^\/rehearsal-output\/backup-[0-9TZ-]+\.tar\.gz$/u.test(archivePath) ||
  checksumPath !== `${archivePath}.sha256`
) {
  throw new Error('Backup returned an unsafe rehearsal evidence path.');
}

await handoffExistingHostEvidenceFile(archivePath);
await handoffExistingHostEvidenceFile(checksumPath);
if (native) await writeHostOwnedEvidenceFile('/rehearsal-output/native-credential-verification.json',
  `${JSON.stringify(native.proof, null, 2)}\n`);
process.stdout.write(result.stdout);

function requiredPath(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Backup omitted ${name}.`);
  }
  return value;
}
