#!/usr/bin/env node
import { createRequire } from 'node:module';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, readlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { invariant, canonicalJson, sha256, validateProductionExpectations, validateProductionManifest,
  postgresCopyQuery, validateRedisObservation, FILESYSTEM_AUTHORITIES } from './production-archive-contract.mjs';
import { observeRedisKey } from './redis-production-observation.mjs';
import { writeHostOwnedEvidenceFile } from './host-evidence-file.mjs';

const appRequire = createRequire('/app/package.json');
const Redis = appRequire('ioredis');
const { DatabaseSync } = appRequire('node:sqlite');

async function main() {
  invariant(process.env.WABP_REHEARSAL_MODE === 'production-archive', 'Production verifier requires explicit offline mode');
  const root = '/rehearsal-output';
  const expectedBytes = await readFile(`${root}/source-expectations.json`);
  const expected = validateProductionExpectations(JSON.parse(expectedBytes));
  const artifact = JSON.parse(await readFile(`${root}/artifact-verification.json`));
  invariant(artifact.mode === 'production-archive' && artifact.expectationsSha256 === sha256(expectedBytes), 'Production expectation evidence differs');
  const backupRoot = `${root}/extracted/${expected.archive.backupId}`;
  const manifestBytes = await readFile(`${backupRoot}/manifest.json`);
  const manifest = JSON.parse(manifestBytes);
  const authorities = validateProductionManifest(manifest, expected, manifestBytes);
  const postgres = await verifyPostgres(expected.postgres);
  const redis = await verifyRedis(expected.redis);
  const filesystem = await verifyFilesystem(manifest, authorities);
  const sqlite = await verifySqlite(authorities.sqliteArchivePaths);
  const evidence = { schemaVersion: 1, mode: 'production-archive', expectationsSha256: sha256(expectedBytes),
    archiveSha256: expected.archive.sha256, manifestSha256: expected.archive.manifestSha256,
    cutoverId: expected.provenance.cutoverId, sourceCaptureObserved: false,
    postgres, redis, filesystem, sqlite, migrationsAppliedDuringRestore: false,
    runtimeProcessesStarted: false, targetOwnership: '62003:62003' };
  await writeHostOwnedEvidenceFile(`${root}/restore-verification.json`, `${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write('Offline production archive inventories verified.\n');
}

async function psql(query, limit, consume) {
  await new Promise((resolve, reject) => {
    const child = spawn('psql', ['--no-psqlrc', '--quiet', '--tuples-only', '--no-align',
      '--set=ON_ERROR_STOP=1', '--command', query], { stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', PGHOST: 'postgres', PGPORT: '5432', PGDATABASE: 'wa_bot',
        PGUSER: 'wa_bot', PGPASSWORD: 'wa_bot', PGCONNECT_TIMEOUT: '10',
        PGOPTIONS: '-c default_transaction_read_only=on -c TimeZone=UTC -c DateStyle=ISO,YMD -c IntervalStyle=postgres -c extra_float_digits=3 -c bytea_output=hex' } });
    let bytes = 0;
    let rejected = false;
    const stop = () => { rejected = true; child.kill('SIGKILL'); };
    const timer = setTimeout(stop, 300_000);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) stop();
      else consume(chunk);
    });
    child.once('error', () => { clearTimeout(timer); reject(new Error('Isolated PostgreSQL inventory process failed')); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && !rejected) resolve();
      else reject(new Error('Isolated PostgreSQL inventory failed or exceeded its bound'));
    });
  });
}

async function queryJson(sql) {
  const chunks = [];
  await psql(sql, 4 * 1024**2, (chunk) => chunks.push(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function verifyPostgres(expected) {
  const tables = await queryJson(`SELECT coalesce(json_agg(q ORDER BY q.schema COLLATE "C",q.name COLLATE "C"),'[]'::json) FROM
    (SELECT n.nspname AS schema,c.relname AS name FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
     AND c.relkind IN ('r','p','m','f')) q`);
  invariant(canonicalJson(tables) === canonicalJson(expected.tables.map(({ schema, name }) => ({ schema, name }))
    .sort((a, b) => a.schema < b.schema ? -1 : a.schema > b.schema ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  'Restored PostgreSQL table inventory differs');
  const extensions = await queryJson(`SELECT coalesce(json_agg(extname ORDER BY extname COLLATE "C"),'[]'::json)
    FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql'`);
  invariant(canonicalJson(extensions) === canonicalJson([...expected.extensions].sort()), 'Restored PostgreSQL extensions differ');
  const unsupported = await queryJson(`SELECT json_build_object('largeObjects',(SELECT count(*) FROM pg_largeobject_metadata),
    'foreignTables',(SELECT count(*) FROM pg_class WHERE relkind='f'))`);
  invariant(unsupported.largeObjects === 0 && unsupported.foreignTables === 0, 'Uncontracted PostgreSQL large-object or foreign-table authority');
  let rows = 0;
  let bytes = 0;
  for (const table of expected.tables) {
    const digest = createHash('sha256');
    let count = 0;
    let copied = 0;
    await psql(postgresCopyQuery(table), table.copyBytes, (chunk) => {
      digest.update(chunk);
      copied += chunk.length;
      for (const byte of chunk) if (byte === 10) count++;
    });
    invariant(copied === table.copyBytes && count === table.rowCount && digest.digest('hex') === table.sha256,
      'Restored PostgreSQL canonical row inventory differs');
    rows += count;
    bytes += copied;
  }
  return { tableCount: tables.length, rowCount: rows, copyBytes: bytes, inventorySha256: sha256(canonicalJson(expected)),
    publicVerified: true, whatsmeowVerified: true, extensionsVerified: true };
}

async function verifyRedis(expected) {
  const client = new Redis({ host: 'redis', port: 6379, db: 0, enableOfflineQueue: false,
    lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 10_000, commandTimeout: 30_000, retryStrategy: null });
  // ioredis default error logging may contain private Redis key names.
  client.on('error', () => {});
  const expectedKeys = new Map(expected.keys.map((key) => [`${key.database}:${key.keySha256}`, key]));
  const seen = new Set();
  let matched = 0;
  let expired = 0;
  try {
    await client.connect();
    for (let database = 0; database < 16; database++) {
      await client.select(database);
      let cursor = '0';
      let iterations = 0;
      do {
        invariant(++iterations <= 200_000, 'Redis inventory scan exceeded its bound');
        const reply = await client.scanBuffer(cursor, 'COUNT', 256);
        cursor = reply[0].toString('ascii');
        for (const key of reply[1]) {
          const identity = `${database}:${sha256(key)}`;
          if (seen.has(identity)) continue;
          const wanted = expectedKeys.get(identity);
          invariant(wanted && seen.size < 100_000, 'Restored Redis has an unlisted key');
          const { actual, observedAtMs } = await observeRedisKey(client, key);
          const status = validateRedisObservation(wanted, actual, observedAtMs);
          if (status === 'matched') matched++;
          else expired++;
          seen.add(identity);
        }
      } while (cursor !== '0');
    }
    const clock = await client.time();
    const observedAtMs = Number(clock[0]) * 1000 + Math.floor(Number(clock[1]) / 1000);
    invariant(observedAtMs >= expected.capturedAtMs, 'Redis restore clock predates capture');
    for (const [identity, wanted] of expectedKeys) if (!seen.has(identity)) {
      validateRedisObservation(wanted, null, observedAtMs);
      expired++;
    }
    return { capturedKeyCount: expected.keys.length, matchedKeyCount: matched, expiredSinceCaptureCount: expired,
      capturedAtMs: expected.capturedAtMs, observedAtMs, absoluteExpirationPreserved: true,
      inventorySha256: sha256(canonicalJson(expected)), streamMetadataVerified: true };
  } finally { client.disconnect(); }
}

async function fileSha256(filename) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filename)) digest.update(chunk);
  return digest.digest('hex');
}

async function verifyFilesystem(manifest) {
  const roots = FILESYSTEM_AUTHORITIES.map((target) => ({ source: `paths${target}`, target }));
  roots.push({ source: 'databases/plugin-sqlite', target: '/app/data/plugin-databases' });
  let fileCount = 0;
  let directoryCount = 0;
  let symlinkCount = 0;
  for (const { source, target } of roots) {
    const wanted = new Map(manifest.files.filter((entry) => entry.path === source || entry.path.startsWith(`${source}/`))
      .map((entry) => [entry.path.slice(source.length).replace(/^\//u, ''), entry]));
    const seen = new Set();
    async function walk(relative) {
      const filename = path.join(target, relative);
      const metadata = await lstat(filename);
      const entry = wanted.get(relative);
      if (!entry && source === 'databases/plugin-sqlite' && relative === '' && wanted.size === 0) {
        invariant(metadata.isDirectory() && (await readdir(filename)).length === 0 && metadata.uid === 62003 && metadata.gid === 62003,
          'Restored empty SQLite authority differs');
        return;
      }
      invariant(entry && metadata.uid === 62003 && metadata.gid === 62003, 'Restored filesystem inventory or ownership differs');
      seen.add(relative);
      if (entry.type === 'file') {
        invariant(metadata.isFile() && metadata.nlink === 1 && metadata.size === entry.sizeBytes &&
          (metadata.mode & 0o777) === entry.mode && await fileSha256(filename) === entry.sha256,
        'Restored filesystem file differs');
        fileCount++;
      } else if (entry.type === 'directory') {
        invariant(metadata.isDirectory() && (metadata.mode & 0o777) === entry.mode, 'Restored filesystem directory differs');
        directoryCount++;
        for (const child of await readdir(filename)) await walk(path.join(relative, child));
      } else {
        invariant(metadata.isSymbolicLink() && await readlink(filename) === entry.target, 'Restored filesystem symlink differs');
        symlinkCount++;
      }
    }
    await walk('');
    invariant(seen.size === wanted.size, 'Restored filesystem inventory is incomplete');
  }
  return { authorityCount: roots.length, fileCount, directoryCount, symlinkCount, exactModesAndBytes: true };
}

async function verifySqlite(archivePaths) {
  for (const archivePath of archivePaths) {
    const filename = path.join('/app/data/plugin-databases', archivePath.slice('databases/plugin-sqlite/'.length));
    const database = new DatabaseSync(filename, { readOnly: true, enableForeignKeyConstraints: true, allowExtension: false });
    try {
      database.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
      const rows = database.prepare('PRAGMA integrity_check').all();
      invariant(rows.length === 1 && Object.values(rows[0])[0] === 'ok', 'Restored SQLite integrity differs');
      invariant(database.prepare('PRAGMA foreign_key_check').all().length === 0, 'Restored SQLite foreign-key integrity differs');
    } finally { database.close(); }
  }
  return { databaseCount: archivePaths.length, allFileDigestsVerified: true, allIntegrityChecksPassed: true,
    allForeignKeyChecksPassed: true };
}

try { await main(); }
catch {
  process.stderr.write('Offline production archive verification failed; source data and connection errors were suppressed.\n');
  process.exitCode = 1;
}
