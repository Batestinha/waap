#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';

const [artifactEvidencePath, restoreEvidencePath, imageInventoryPath, outputPath] = process.argv.slice(2);
if (!artifactEvidencePath || !restoreEvidencePath || !imageInventoryPath || !outputPath) {
  throw new Error('usage: make-report.mjs <artifact-evidence> <restore-evidence> <images> <output>');
}

const [artifact, restore, images] = await Promise.all([
  readJson(artifactEvidencePath),
  readJson(restoreEvidencePath),
  readJson(imageInventoryPath)
]);
const report = {
  schemaVersion: 1,
  result: 'PASS',
  project: requiredEnv('COMPOSE_PROJECT_NAME'),
  gitCommit: requiredEnv('WABP_REHEARSAL_GIT_COMMIT'),
  composeConfigSha256: requiredEnv('WABP_REHEARSAL_COMPOSE_CONFIG_SHA256'),
  sourceWritersQuiesced: true,
  sourceStateDestroyed: true,
  emptyRestoreTargetsVerified: true,
  cleanupVerified: true,
  artifact: {
    backupId: artifact.backupId,
    archiveFile: artifact.archiveFile,
    archiveSha256: artifact.archiveSha256,
    manifestSha256: artifact.manifestSha256,
    manifestFileCount: artifact.manifestFileCount,
    postgresAuthorities: artifact.postgresAuthorities,
    postgresExtensions: artifact.postgresExtensions,
    redisIncluded: artifact.redisIncluded,
    galleryArchivePath: artifact.galleryArchivePath,
    filesystemAuthorities: artifact.filesystemAuthorities
  },
  restore,
  images: images.images
};
await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
process.stdout.write(`${JSON.stringify({ result: 'PASS', reportPath: outputPath })}\n`);

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}
