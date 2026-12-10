import { createHash } from 'node:crypto';
import path from 'node:path';

export const PRODUCTION_ARCHIVE_SCHEMA = 'topomare.wabp.production-archive-rehearsal.v1';
export const FILESYSTEM_AUTHORITIES = Object.freeze([
  '/app/data/wwebjs_auth',
  '/app/data/operator-console-whatsapp-web', '/app/data/media-storage',
  '/app/data/plugin-installations', '/runtime-bindings'
]);
/**
 * Trees that archives made before their removal still carry and that are never restored: the Baileys auth folder
 * (WABP removed Baileys on 2026-12-09). Drop an entry once no retained archive has it.
 */
export const RETIRED_FILESYSTEM_AUTHORITIES = Object.freeze(['/app/data/baileys_auth']);
export const MAX_EXPECTATIONS_BYTES = 16 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 64 * 1024 ** 3;
export const MAX_EXTRACTED_BYTES = 128 * 1024 ** 3;
const HASH = /^[a-f0-9]{64}$/u;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u;
const REDIS_TYPES = new Set(['string', 'list', 'set', 'zset', 'hash', 'stream']);
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

export function invariant(value, message) {
  if (!value) throw new Error(message);
}

function exact(value, names, label) {
  invariant(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...names].sort().join(','), `${label} has an invalid shape`);
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function safeRelativePath(value) {
  invariant(typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !/[\\\u0000-\u001f\u007f]/u.test(value) && !path.posix.isAbsolute(value) &&
    !value.split('/').some((part) => ['', '.', '..'].includes(part)), 'Unsafe archive-relative path');
  return value;
}

export function validateProductionExpectations(value) {
  exact(value, ['schemaVersion', 'archive', 'provenance', 'postgres', 'redis'], 'Production expectations');
  invariant(value.schemaVersion === PRODUCTION_ARCHIVE_SCHEMA, 'Unsupported production expectations schema');
  exact(value.archive, ['sha256', 'manifestSha256', 'backupId', 'composeProjectName', 'sharedVolumePrefix'], 'Archive pins');
  invariant(matches(HASH, value.archive.sha256) && matches(HASH, value.archive.manifestSha256), 'Archive and manifest SHA-256 pins are required');
  invariant(matches(/^backup-[0-9TZ-]{8,64}$/u, value.archive.backupId), 'Invalid pinned backup ID');
  for (const name of ['composeProjectName', 'sharedVolumePrefix']) {
    invariant(matches(/^[a-z0-9][a-z0-9_-]{0,127}$/u, value.archive[name]), `Invalid source ${name}`);
  }
  exact(value.provenance, ['sourceCommit', 'restoreReleaseSetSha256', 'captureId', 'cutoverId', 'captureReceiptSha256', 'capturedAt'], 'Capture provenance');
  invariant(matches(/^[a-f0-9]{40}$/u, value.provenance.sourceCommit) &&
    matches(HASH, value.provenance.restoreReleaseSetSha256) &&
    matches(HASH, value.provenance.captureReceiptSha256) &&
    matches(/^[a-z0-9][a-z0-9-]{7,79}$/u, value.provenance.cutoverId) &&
    matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u, value.provenance.captureId) &&
    matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u, value.provenance.capturedAt) &&
    Number.isFinite(Date.parse(value.provenance.capturedAt)), 'Invalid bounded capture provenance');
  exact(value.postgres, ['algorithm', 'extensions', 'tables'], 'PostgreSQL inventory');
  invariant(value.postgres.algorithm === 'pg16-jsonb-copy-text-v1', 'Unsupported PostgreSQL inventory algorithm');
  invariant(Array.isArray(value.postgres.extensions) && value.postgres.extensions.length <= 256 &&
    value.postgres.extensions.every((item) => matches(/^[a-z_][a-z0-9_-]*$/u, item)) &&
    new Set(value.postgres.extensions).size === value.postgres.extensions.length, 'Invalid PostgreSQL extension inventory');
  invariant(Array.isArray(value.postgres.tables) && value.postgres.tables.length > 0 &&
    value.postgres.tables.length <= 20_000, 'A bounded complete PostgreSQL table inventory is required');
  const tables = new Set();
  for (const table of value.postgres.tables) {
    exact(table, ['schema', 'name', 'rowCount', 'copyBytes', 'sha256'], 'PostgreSQL table inventory');
    invariant(['public', 'whatsmeow'].includes(table.schema) && matches(IDENTIFIER, table.name) &&
      Number.isSafeInteger(table.rowCount) && table.rowCount >= 0 &&
      Number.isSafeInteger(table.copyBytes) && table.copyBytes >= 0 && table.copyBytes <= MAX_EXTRACTED_BYTES &&
      matches(HASH, table.sha256), 'Invalid PostgreSQL table inventory');
    const identity = `${table.schema}.${table.name}`;
    invariant(!tables.has(identity), 'Duplicate PostgreSQL table inventory');
    tables.add(identity);
  }
  invariant(['public', 'whatsmeow'].every((schema) => value.postgres.tables.some((table) => table.schema === schema)),
    'Both public and whatsmeow inventories are required');
  exact(value.redis, ['algorithm', 'capturedAtMs', 'keys'], 'Redis inventory');
  invariant(value.redis.algorithm === 'redis7-logical-sha256-absolute-expiry-v1' &&
    Number.isSafeInteger(value.redis.capturedAtMs) && value.redis.capturedAtMs === Date.parse(value.provenance.capturedAt) &&
    Array.isArray(value.redis.keys) && value.redis.keys.length <= 100_000, 'Invalid Redis inventory or capture clock');
  const keys = new Set();
  for (const key of value.redis.keys) {
    exact(key, ['database', 'keySha256', 'type', 'valueSha256', 'expiresAtMs'], 'Redis key inventory');
    invariant(Number.isInteger(key.database) && key.database >= 0 && key.database < 16 &&
      matches(HASH, key.keySha256) && matches(HASH, key.valueSha256) && REDIS_TYPES.has(key.type) &&
      (key.expiresAtMs === null || (Number.isSafeInteger(key.expiresAtMs) && key.expiresAtMs > value.redis.capturedAtMs)),
    'Invalid Redis key inventory');
    const identity = `${key.database}:${key.keySha256}`;
    invariant(!keys.has(identity), 'Duplicate Redis key inventory');
    keys.add(identity);
  }
  return value;
}

export function validateProductionManifest(manifest, expected, manifestBytes) {
  invariant(sha256(manifestBytes) === expected.archive.manifestSha256,
    'Production manifest does not match the independently supplied SHA-256');
  invariant(manifest.backupVersion === 3 && manifest.backupId === expected.archive.backupId &&
    manifest.composeProjectName === expected.archive.composeProjectName &&
    manifest.sharedVolumePrefix === expected.archive.sharedVolumePrefix &&
    typeof manifest.createdAt === 'string' && Number.isFinite(Date.parse(manifest.createdAt)) &&
    Date.parse(manifest.createdAt) >= Date.parse(expected.provenance.capturedAt), 'Production archive provenance differs from expected pins');
  const dumps = manifest.databases?.postgres?.dumps;
  invariant(manifest.databases?.postgres?.included === true && Array.isArray(dumps) && dumps.length === 2,
    'Production archive requires separate platform and whatsmeow dumps');
  for (const id of ['platform', 'whatsmeow']) {
    const dump = dumps.find((entry) => entry.id === id);
    invariant(dump?.included === true && dump.archivePath === `databases/postgres/${id}.pgdump` &&
      dump.schema === (id === 'platform' ? 'public' : 'whatsmeow') && Array.isArray(dump.extensions),
    'Production PostgreSQL authority is missing or not independently scoped');
  }
  invariant(JSON.stringify([...new Set(dumps.flatMap((entry) => entry.extensions))].sort()) ===
    JSON.stringify([...expected.postgres.extensions].sort()), 'Production PostgreSQL extensions differ');
  invariant(manifest.databases.redis?.included === true &&
    manifest.databases.redis.archivePath === 'databases/redis/dump.rdb', 'Production Redis RDB is missing');
  invariant(manifest.databases.pluginSqlite?.included === true &&
    manifest.databases.pluginSqlite.sourceRoot === '/app/data/plugin-databases' &&
    Array.isArray(manifest.databases.pluginSqlite.databases), 'Production SQLite inventory is missing');
  const sqlite = new Set();
  for (const entry of manifest.databases.pluginSqlite.databases) {
    safeRelativePath(entry.archivePath);
    invariant(entry.archivePath.startsWith('databases/plugin-sqlite/') && entry.archivePath.endsWith('.sqlite') &&
      entry.consistency === 'sqlite vacuum into' && !sqlite.has(entry.archivePath), 'Invalid or duplicate SQLite authority');
    sqlite.add(entry.archivePath);
  }
  const copied = manifest.filesystemPaths?.copiedPaths;
  const copiedSources = Array.isArray(copied) ? copied.map((entry) => entry?.sourcePath) : [];
  invariant(manifest.filesystemPaths?.included === true && Array.isArray(copied) &&
    new Set(copiedSources).size === copied.length &&
    FILESYSTEM_AUTHORITIES.every((root) => copiedSources.includes(root)) &&
    copied.every((entry) => (FILESYSTEM_AUTHORITIES.includes(entry.sourcePath) ||
      RETIRED_FILESYSTEM_AUTHORITIES.includes(entry.sourcePath)) && entry.archivePath === `paths${entry.sourcePath}`),
  'Production filesystem authorities are incomplete or outside the reviewed set');
  invariant(Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= 250_000,
    'Production archive lacks a bounded complete file inventory');
  const entries = new Map();
  for (const entry of manifest.files) {
    safeRelativePath(entry.path);
    invariant(!entries.has(entry.path), 'Duplicate production file inventory');
    invariant(['file', 'directory', 'symlink'].includes(entry.type), 'Unsupported production archive entry');
    if (entry.type === 'file') invariant(Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes >= 0 &&
      matches(HASH, entry.sha256), 'Invalid production file digest');
    if (entry.type !== 'symlink') invariant(Number.isInteger(entry.mode) && entry.mode >= 0 && entry.mode <= 0o777 &&
      (entry.mode & (entry.type === 'directory' ? 0o500 : 0o400)) === (entry.type === 'directory' ? 0o500 : 0o400),
    'Production archive entries must retain owner-readable permissions');
    entries.set(entry.path, entry);
    const authority = [...copied.map((root) => root.archivePath), 'databases/plugin-sqlite']
      .find((root) => entry.path === root || entry.path.startsWith(`${root}/`));
    const databaseFiles = ['databases/postgres/platform.pgdump', 'databases/postgres/whatsmeow.pgdump', 'databases/redis/dump.rdb'];
    const roots = [...copied.map((root) => root.archivePath), ...databaseFiles, 'databases/plugin-sqlite'];
    invariant(authority || databaseFiles.includes(entry.path) ||
      (entry.type === 'directory' && roots.some((root) => root.startsWith(`${entry.path}/`))), 'Unreviewed archive authority');
    if (entry.type === 'symlink') {
      invariant(authority && typeof entry.target === 'string' && entry.target.length <= 1024 &&
        !path.posix.isAbsolute(entry.target) && !/[\\\u0000-\u001f\u007f]/u.test(entry.target), 'Unsafe production symlink');
      const target = path.posix.resolve('/', path.posix.dirname(entry.path), entry.target);
      invariant(target === `/${authority}` || target.startsWith(`/${authority}/`), 'Cross-authority production symlink');
    }
  }
  for (const filename of ['databases/postgres/platform.pgdump', 'databases/postgres/whatsmeow.pgdump',
    'databases/redis/dump.rdb', ...sqlite]) invariant(entries.get(filename)?.type === 'file', 'Missing manifested database authority');
  for (const root of copied) invariant(entries.get(root.archivePath)?.type === 'directory', 'Missing manifested filesystem root');
  for (const entry of manifest.files.filter((item) => item.type === 'symlink')) {
    const authority = [...copied.map((root) => root.archivePath), 'databases/plugin-sqlite']
      .find((root) => entry.path.startsWith(`${root}/`));
    const resolved = path.posix.dirname(entry.path).split('/');
    const remaining = entry.target.split('/');
    let links = 0;
    while (remaining.length) {
      const component = remaining.shift();
      if (component === '' || component === '.') continue;
      if (component === '..') resolved.pop();
      else resolved.push(component);
      const current = resolved.join('/');
      invariant(current === authority || current.startsWith(`${authority}/`), 'Symlink chain crosses authority');
      const linked = entries.get(current);
      if (linked?.type === 'symlink') {
        invariant(++links <= 40, 'Cyclic or excessive production symlink chain');
        resolved.pop();
        remaining.unshift(...linked.target.split('/'));
      }
    }
  }
  for (const entry of manifest.files) {
    if (entry.type === 'file' && entry.path.startsWith('databases/plugin-sqlite/')) {
      invariant(sqlite.has(entry.path), 'Unlisted plugin SQLite file');
    }
  }
  return { postgresAuthorities: ['platform', 'whatsmeow'], postgresExtensions: [...expected.postgres.extensions].sort(),
    sqliteArchivePaths: [...sqlite].sort(), filesystemAuthorities: [...FILESYSTEM_AUTHORITIES] };
}

export function postgresCopyQuery(table) {
  invariant(['public', 'whatsmeow'].includes(table.schema) && matches(IDENTIFIER, table.name), 'Unsafe PostgreSQL inventory identifier');
  return `COPY (SELECT to_jsonb(t)::text FROM ONLY "${table.schema}"."${table.name}" AS t ORDER BY to_jsonb(t)::text COLLATE "C") TO STDOUT WITH (FORMAT text, ENCODING 'UTF8')`;
}

export function validateRedisObservation(expected, actual, observedAtMs) {
  invariant(Number.isSafeInteger(observedAtMs), 'Redis observation requires its absolute server clock');
  if (actual === null) {
    invariant(expected.expiresAtMs !== null && expected.expiresAtMs <= observedAtMs,
      'A non-expired captured Redis key is missing');
    return 'expired-since-capture';
  }
  invariant(actual.type === expected.type && actual.valueSha256 === expected.valueSha256 &&
    actual.expiresAtMs === expected.expiresAtMs, 'Restored Redis value, type, or absolute deadline differs');
  return 'matched';
}

// Length-framed raw bytes, never JSON text or a Redis-internal DUMP encoding.
// Hash fields and set members are binary sorted; lists and ZRANGE retain order.
export function redisValueSha256(type, values) {
  invariant(REDIS_TYPES.has(type) && type !== 'stream' && Array.isArray(values) && values.every(Buffer.isBuffer) &&
    values.length <= 200_000 && values.reduce((sum, value) => sum + value.length, 0) <= 16 * 1024**2,
  'Unsupported or oversized Redis logical value');
  let ordered = [...values];
  if (type === 'string') invariant(ordered.length === 1, 'Invalid Redis string inventory');
  if (type === 'set') ordered.sort(Buffer.compare);
  if (type === 'hash') {
    invariant(ordered.length % 2 === 0, 'Invalid Redis hash inventory');
    const pairs = [];
    for (let i = 0; i < ordered.length; i += 2) pairs.push([ordered[i], ordered[i + 1]]);
    ordered = pairs.sort((left, right) => Buffer.compare(left[0], right[0])).flat();
  }
  if (type === 'zset') invariant(ordered.length % 2 === 0, 'Invalid Redis sorted-set inventory');
  const digest = createHash('sha256').update(`${type}\0`);
  for (const value of ordered) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(value.length));
    digest.update(length).update(value);
  }
  return digest.digest('hex');
}
