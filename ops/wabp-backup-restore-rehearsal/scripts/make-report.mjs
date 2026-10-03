#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const [artifactEvidencePath, restoreEvidencePath, imageInventoryPath, outputPath] = process.argv.slice(2);
if (!artifactEvidencePath || !restoreEvidencePath || !imageInventoryPath || !outputPath) {
  throw new Error('usage: make-report.mjs <artifact-evidence> <restore-evidence> <images> <output>');
}

const [artifact, restore, images] = await Promise.all([
  readJson(artifactEvidencePath),
  readJson(restoreEvidencePath),
  readJson(imageInventoryPath)
]);
const nativeCredentials = artifact.mode === 'production-archive' ? null
  : await readJson(join(dirname(artifactEvidencePath), 'native-credential-verification.json'));
if (artifact.mode !== 'production-archive' && (!nativeCredentials ||
    nativeCredentials.schemaVersion !== 'topomare.wabp.native-backup-credentials.v1' ||
    nativeCredentials.result !== 'PASS' || nativeCredentials.postgresServiceFilesRemoved !== 3 ||
    !/^[0-9a-f]{64}$/u.test(nativeCredentials.helperSha256 ?? '') ||
    !/^psql \(PostgreSQL\) 16\./u.test(nativeCredentials.clients?.psql ?? '') ||
    !/^pg_dump \(PostgreSQL\) 16\./u.test(nativeCredentials.clients?.pgDump ?? '') ||
    !/^redis-cli 7\./u.test(nativeCredentials.clients?.redisCli ?? '') ||
    nativeCredentials.tlsPositiveHandshakeVerified !== false || nativeCredentials.productionCredentialsUsed !== false ||
    !['postgresServiceOptionsVerified', 'postgresPrivateFileModesVerified', 'postgresPlaintextFixtureVerified',
      'postgresWrongPasswordRefused', 'postgresRequiredTlsRefused', 'redisAclAuthenticationVerified', 'redisWrongPasswordRefused',
      'redisFixtureUserRemoved', 'officialBackupUsedNativeCredentialRoutes'].every((key) => nativeCredentials[key] === true))) {
  throw new Error('Native backup credential fixture proof is incomplete.');
}
const report = {
  schemaVersion: 1,
  result: 'PASS',
  mode: artifact.mode ?? 'fixture',
  project: requiredEnv('COMPOSE_PROJECT_NAME'),
  gitCommit: requiredEnv('WABP_REHEARSAL_GIT_COMMIT'),
  composeConfigSha256: requiredEnv('WABP_REHEARSAL_COMPOSE_CONFIG_SHA256'),
  sourceCaptureObserved: artifact.mode !== 'production-archive',
  sourceWritersQuiesced: artifact.mode === 'production-archive' ? null : true,
  sourceStateDestroyed: artifact.mode !== 'production-archive',
  ...(artifact.mode === 'production-archive' ? { expectationsSha256: artifact.expectationsSha256,
    suppliedProvenance: artifact.suppliedProvenance, cutoverId: artifact.suppliedProvenance.cutoverId } : {}),
  emptyRestoreTargetsVerified: true,
  cleanupVerified: true,
  ...(nativeCredentials ? { nativeCredentials } : {}),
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
    sqliteArchivePaths: artifact.sqliteArchivePaths,
    filesystemAuthorities: artifact.filesystemAuthorities
  },
  restore,
  images: images.images
};
await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
process.stdout.write(`${JSON.stringify({ result: 'PASS', reportPath: outputPath })}\n`);

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}
