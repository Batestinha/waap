#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, readlink, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateProductionExpectations, validateProductionManifest } from './production-archive-contract.mjs';
import {
  applyVerifiedBackupEntryModes,
  normalizeBackupEntryMode
} from '../../../scripts/lib/backup-entry-mode-contract.mjs';
import { assertPostgresExtensionContract } from '../../../scripts/lib/postgres-extension-contract.mjs';

const [archivePathInput, extractionParentInput, expectationsPathInput, productionExpectationsPin] = process.argv.slice(2);
if (!archivePathInput || !extractionParentInput || !expectationsPathInput) {
  throw new Error('usage: verify-backup.mjs <archive.tar.gz> <extraction-parent> <source-expectations.json>');
}

const archivePath = path.resolve(archivePathInput);
const extractionParent = path.resolve(extractionParentInput);
const expectationsPath = path.resolve(expectationsPathInput);
const checksumPath = `${archivePath}.sha256`;
const expectationsBytes = await readFile(expectationsPath);
const expectations = JSON.parse(expectationsBytes);
const production = productionExpectationsPin !== undefined;
if (production) {
  if (!/^[a-f0-9]{64}$/u.test(productionExpectationsPin) || sha256(expectationsBytes) !== productionExpectationsPin) {
    throw new Error('Production expectations pin mismatch.');
  }
  validateProductionExpectations(expectations);
}
const archiveSha256 = await sha256File(archivePath);
const checksum = (await readFile(checksumPath, 'utf8')).trim().match(/^([a-f0-9]{64})  ([^/]+)$/);
if (!checksum || checksum[1] !== archiveSha256 || checksum[2] !== path.basename(archivePath)) {
  throw new Error('Backup archive SHA-256 sidecar does not match the exact archive.');
}

await mkdir(extractionParent, { recursive: true, mode: 0o700 });
if ((await readdir(extractionParent)).length !== 0) {
  throw new Error('Backup extraction target must be empty.');
}
let rootName;
if (production) {
  if (archiveSha256 !== expectations.archive.sha256) throw new Error('Production archive pin mismatch.');
  rootName = expectations.archive.backupId;
  run('python3', [fileURLToPath(new URL('./extract-production-archive.py', import.meta.url)),
    archivePath, extractionParent, rootName, expectations.archive.manifestSha256]);
} else {
const listing = run('tar', ['-tzf', archivePath]).stdout
  .split('\n')
  .filter(Boolean);
if (listing.length === 0) throw new Error('Backup archive is empty.');
for (const entry of listing) assertSafeArchivePath(entry);
const roots = new Set(listing.map((entry) => entry.replace(/^\.\//, '').split('/')[0]).filter(Boolean));
if (roots.size !== 1) throw new Error('Backup archive must contain exactly one top-level directory.');
[rootName] = roots;
if (!/^backup-[0-9TZ-]+$/.test(rootName)) throw new Error('Backup archive top-level directory is invalid.');

run('tar', [
  '-xzf', archivePath,
  '--no-same-owner',
  '--no-same-permissions',
  '-C', extractionParent
]);
}

const backupRoot = path.join(extractionParent, rootName);
const actualRoot = await realpath(backupRoot);
if (actualRoot !== backupRoot) throw new Error('Extracted backup root is not canonical.');
await assertSafeExtractedTree(backupRoot, backupRoot);

const manifestPath = path.join(backupRoot, 'manifest.json');
const manifestBytes = await readFile(manifestPath);
const manifest = JSON.parse(manifestBytes.toString('utf8'));
if (manifest.backupVersion !== 3 || manifest.backupId !== rootName) {
  throw new Error('Backup manifest version or ID is invalid.');
}
if (!production && manifest.composeProjectName !== process.env.COMPOSE_PROJECT_NAME) {
  throw new Error('Backup manifest Compose project does not match this isolated rehearsal.');
}
const productionAuthorities = production ? validateProductionManifest(manifest, expectations, manifestBytes) : null;

const listedFiles = new Map();
for (const entry of manifest.files ?? []) {
  assertSafeRelativePath(entry.path);
  if (listedFiles.has(entry.path)) throw new Error(`Duplicate backup manifest path: ${entry.path}`);
  listedFiles.set(entry.path, entry);
  const filePath = path.join(backupRoot, ...entry.path.split('/'));
  const metadata = await lstat(filePath);
  if (entry.type === 'file') {
    normalizeBackupEntryMode(entry.mode, `Backup manifest mode for ${entry.path}`);
    if (
      !metadata.isFile()
      || metadata.nlink !== 1
      || metadata.size !== entry.sizeBytes
      || await sha256File(filePath) !== entry.sha256
    ) {
      throw new Error(`Backup manifest digest mismatch: ${entry.path}`);
    }
  } else if (entry.type === 'directory') {
    normalizeBackupEntryMode(entry.mode, `Backup manifest mode for ${entry.path}`);
    if (!metadata.isDirectory()) {
      throw new Error(`Backup manifest directory mismatch: ${entry.path}`);
    }
  } else if (entry.type === 'symlink') {
    if (!metadata.isSymbolicLink() || await readlink(filePath) !== entry.target) {
      throw new Error(`Backup manifest symlink mismatch: ${entry.path}`);
    }
  } else {
    throw new Error(`Backup manifest contains unsupported entry type: ${entry.path}`);
  }
}

const actualEntries = await listTreeEntries(backupRoot, backupRoot);
for (const entry of actualEntries) {
  if (entry.path === 'manifest.json') continue;
  if (!listedFiles.has(entry.path)) throw new Error(`Unmanifested backup entry: ${entry.path}`);
}

await applyVerifiedBackupEntryModes(backupRoot, [...listedFiles.values()]);

const postgresDumps = manifest.databases?.postgres?.dumps ?? [];
for (const expectedId of ['platform', 'whatsmeow']) {
  const dump = postgresDumps.find((candidate) => candidate.id === expectedId);
  if (!dump?.included || typeof dump.archivePath !== 'string') {
    throw new Error(`Backup omitted required PostgreSQL authority: ${expectedId}`);
  }
  if (!Array.isArray(dump.extensions)) {
    throw new Error(`Backup omitted the PostgreSQL extension contract: ${expectedId}`);
  }
}
const postgresExtensions = assertPostgresExtensionContract(
  production ? expectations.postgres.extensions : expectations.postgresExtensions,
  production ? [...new Set(postgresDumps.flatMap((entry) => entry.extensions))] : postgresDumps.flatMap((entry) => entry.extensions),
  'Backup manifest'
);
if (manifest.databases?.redis?.included !== true) throw new Error('Backup omitted Redis.');
const galleryArchivePath = production ? undefined : `databases/plugin-sqlite/${expectations.gallery.relativeDatabasePath}`;
if (!production && !(manifest.databases?.pluginSqlite?.databases ?? []).some((entry) => entry.archivePath === galleryArchivePath)) {
  throw new Error('Backup omitted the account-scoped Gallery SQLite database.');
}

const copiedSourcePaths = new Set((manifest.filesystemPaths?.copiedPaths ?? []).map((entry) => entry.sourcePath));
for (const requiredSource of [
  '/app/data/wwebjs_auth',
  '/app/data/baileys_auth',
  '/app/data/operator-console-whatsapp-web',
  '/app/data/media-storage',
  '/app/data/plugin-installations',
  '/runtime-bindings'
]) {
  if (!copiedSourcePaths.has(requiredSource)) throw new Error(`Backup omitted filesystem authority: ${requiredSource}`);
}

const evidence = {
  schemaVersion: 1,
  mode: production ? 'production-archive' : 'fixture',
  ...(production ? { expectationsSha256: productionExpectationsPin, suppliedProvenance: expectations.provenance,
    sourceCaptureObserved: false, sqliteArchivePaths: productionAuthorities.sqliteArchivePaths } : {}),
  backupId: manifest.backupId,
  archiveFile: path.basename(archivePath),
  archiveSha256,
  manifestSha256: sha256(manifestBytes),
  manifestFileCount: manifest.files.length,
  permissionContract: 'manifest-v3-exact-posix-mode',
  postgresAuthorities: postgresDumps.map((entry) => entry.id),
  postgresExtensions,
  redisIncluded: true,
  galleryArchivePath,
  filesystemAuthorities: [...copiedSourcePaths].sort(),
  extractionRoot: backupRoot
};
const evidencePath = path.join(path.dirname(archivePath), 'artifact-verification.json');
await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
process.stdout.write(`${JSON.stringify({ verified: true, evidencePath, backupRoot })}\n`);

function assertSafeArchivePath(value) {
  const normalized = value.replace(/^\.\//, '').replace(/\/$/, '');
  if (!normalized) return;
  assertSafeRelativePath(normalized);
}

function assertSafeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || path.posix.isAbsolute(value)) {
    throw new Error(`Unsafe backup path: ${String(value)}`);
  }
  const parts = value.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`Unsafe backup path: ${value}`);
  }
}

async function assertSafeExtractedTree(root, current) {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const entryPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      await assertSafeExtractedTree(root, entryPath);
      continue;
    }
    if (!entry.isSymbolicLink()) continue;
    const target = await readlink(entryPath);
    if (path.isAbsolute(target)) throw new Error(`Absolute symlink in backup: ${entryPath}`);
    const resolved = path.resolve(path.dirname(entryPath), target);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Escaping symlink in backup: ${entryPath}`);
    }
  }
}

async function listTreeEntries(root, current) {
  const result = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const entryPath = path.join(current, entry.name);
    const relative = path.relative(root, entryPath).split(path.sep).join('/');
    const metadata = await lstat(entryPath);
    if (metadata.isDirectory()) {
      result.push({ path: relative, type: 'directory' });
      result.push(...await listTreeEntries(root, entryPath));
    } else if (metadata.isSymbolicLink()) {
      result.push({ path: relative, type: 'symlink' });
    } else if (metadata.isFile()) {
      result.push({ path: relative, type: 'file' });
    } else {
      throw new Error(`Unsupported extracted backup entry: ${relative}`);
    }
  }
  return result;
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${String(result.stderr || '').trim()}`);
  return result;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function sha256File(filePath) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) digest.update(chunk);
  return digest.digest('hex');
}
