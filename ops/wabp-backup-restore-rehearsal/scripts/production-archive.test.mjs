import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { PRODUCTION_ARCHIVE_SCHEMA, FILESYSTEM_AUTHORITIES, RETIRED_FILESYSTEM_AUTHORITIES, canonicalJson, sha256, validateProductionExpectations,
  validateProductionManifest, postgresCopyQuery, validateRedisObservation, redisValueSha256, safeRelativePath } from './production-archive-contract.mjs';
import { redisStreamValueSha256 } from './redis-stream-inventory.mjs';
import { stageProductionArchive } from './stage-production-archive.mjs';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const digest = '1'.repeat(64);
function expectations() {
  const capturedAt = '2026-09-08T12:34:56.000Z';
  return { schemaVersion: PRODUCTION_ARCHIVE_SCHEMA,
    archive: { sha256: digest, manifestSha256: digest, backupId: 'backup-2026-09-08T12-34-56-000Z', composeProjectName: 'source-fixture', sharedVolumePrefix: 'fixture' },
    provenance: { sourceCommit: '2'.repeat(40), restoreReleaseSetSha256: digest, captureId: 'capture-fixture',
      cutoverId: 'cutover-fixture-20260908', captureReceiptSha256: digest, capturedAt },
    postgres: { algorithm: 'pg16-jsonb-copy-text-v1', extensions: ['pg_trgm'], tables: ['public', 'whatsmeow'].map((schema) =>
      ({ schema, name: 'fixture_rows', rowCount: 0, copyBytes: 0, sha256: sha256('') })) },
    redis: { algorithm: 'redis7-logical-sha256-absolute-expiry-v1', capturedAtMs: Date.parse(capturedAt), keys: [] } };
}
function manifest(expected) {
  const files = new Map();
  function add(filename, type = 'directory') {
    for (let parent = path.posix.dirname(filename); parent !== '.'; parent = path.posix.dirname(parent)) {
      files.set(parent, { path: parent, type: 'directory', mode: 0o700 });
    }
    files.set(filename, { path: filename, type, mode: type === 'directory' ? 0o700 : 0o600,
      ...(type === 'file' ? { sizeBytes: 7, sha256: sha256('fixture') } : {}) });
  }
  for (const filename of ['databases/postgres/platform.pgdump', 'databases/postgres/whatsmeow.pgdump',
    'databases/redis/dump.rdb', 'databases/plugin-sqlite/account/gallery.sqlite']) add(filename, 'file');
  for (const root of FILESYSTEM_AUTHORITIES) { add(`paths${root}`); add(`paths${root}/fixture.bin`, 'file'); }
  return { backupVersion: 3, backupId: expected.archive.backupId, createdAt: expected.provenance.capturedAt,
    composeProjectName: expected.archive.composeProjectName, sharedVolumePrefix: expected.archive.sharedVolumePrefix,
    databases: { postgres: { included: true, dumps: ['platform', 'whatsmeow'].map((id) => ({ id, included: true,
      archivePath: `databases/postgres/${id}.pgdump`, schema: id === 'platform' ? 'public' : 'whatsmeow', extensions: id === 'platform' ? ['pg_trgm'] : [] })) },
    redis: { included: true, archivePath: 'databases/redis/dump.rdb' },
    pluginSqlite: { included: true, sourceRoot: '/app/data/plugin-databases', databases: [
      { archivePath: 'databases/plugin-sqlite/account/gallery.sqlite', consistency: 'sqlite vacuum into' }] } },
    filesystemPaths: { included: true, copiedPaths: FILESYSTEM_AUTHORITIES.map((sourcePath) => ({ sourcePath, archivePath: `paths${sourcePath}` })) },
    files: [...files.values()] };
}
function pinManifest(expected, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  expected.archive.manifestSha256 = sha256(bytes);
  return bytes;
}

test('strict detached contract rejects missing, extra, malformed, duplicated and unbounded expectations', () => {
  assert.equal(validateProductionExpectations(expectations()).schemaVersion, PRODUCTION_ARCHIVE_SCHEMA);
  const mutations = [
    (value) => { delete value.provenance.captureReceiptSha256; },
    (value) => { value.provenance.cutoverId = '../../live'; },
    (value) => { value.archive.sha256 = ''; },
    (value) => { value.provenance.sourceCommit = [value.provenance.sourceCommit]; },
    (value) => { value.archive.sha256 = [value.archive.sha256]; },
    (value) => { delete value.provenance.restoreReleaseSetSha256; value.provenance.coordinatedReleaseDigest = `sha256:${digest}`; },
    (value) => { value.provenance.liveDatabaseUrl = 'never-consumed'; },
    (value) => { value.postgres.tables.push(value.postgres.tables[0]); },
    (value) => { value.postgres.tables[0].name = 'x"; DROP DATABASE x;--'; },
    (value) => { value.postgres.tables[0].copyBytes = Number.MAX_SAFE_INTEGER; },
    (value) => { value.redis.capturedAtMs++; },
    (value) => { value.postgres.tables.pop(); }
  ];
  for (const mutate of mutations) { const value = expectations(); mutate(value); assert.throws(() => validateProductionExpectations(value)); }
});

test('complete manifest binds exact source, separate SQL authorities, SQLite, all trees, modes and digest', () => {
  const expected = expectations();
  const value = manifest(expected);
  const bytes = pinManifest(expected, value);
  const verified = validateProductionManifest(value, expected, bytes);
  assert.equal(verified.filesystemAuthorities.length, 5);
  assert.deepEqual(verified.sqliteArchivePaths, ['databases/plugin-sqlite/account/gallery.sqlite']);
  assert.throws(() => validateProductionManifest(value, expected, Buffer.from('changed')));
  for (const mutate of [
    (item) => { item.composeProjectName = 'another-epoch'; },
    (item) => { item.databases.postgres.dumps[1].included = false; },
    (item) => { item.filesystemPaths.copiedPaths.pop(); },
    (item) => { item.databases.pluginSqlite.databases = []; },
    (item) => { item.files[0].mode = 0o7777; },
    (item) => { item.files.push({ path: 'paths/app/data/media-storage/link', type: 'symlink', target: '../../../../etc/passwd' }); },
    (item) => { item.files.push({ path: 'paths/app/data/media-storage/link', type: 'symlink', target: '../wwebjs_auth/fixture.bin' }); },
    (item) => { item.files.push({ path: 'paths/app/data/media-storage/alias', type: 'symlink', target: '.' },
      { path: 'paths/app/data/media-storage/link', type: 'symlink', target: 'alias/../outside' }); }
  ]) {
    const item = structuredClone(value); mutate(item);
    const changedBytes = pinManifest(expected, item);
    assert.throws(() => validateProductionManifest(item, expected, changedBytes));
  }
});

test('archives from before a tree was retired still validate; the retired tree is not a restored authority', () => {
  const expected = expectations();
  const value = manifest(expected);
  const [retired] = RETIRED_FILESYSTEM_AUTHORITIES;
  value.filesystemPaths.copiedPaths.splice(1, 0, { sourcePath: retired, archivePath: `paths${retired}` });
  value.files.push({ path: `paths${retired}`, type: 'directory', mode: 0o700 },
    { path: `paths${retired}/creds.json`, type: 'file', mode: 0o600, sizeBytes: 7, sha256: sha256('fixture') });
  const verified = validateProductionManifest(value, expected, pinManifest(expected, value));
  assert.deepEqual(verified.filesystemAuthorities, [...FILESYSTEM_AUTHORITIES]);
  for (const mutate of [
    (item) => { item.filesystemPaths.copiedPaths.push({ sourcePath: retired, archivePath: `paths${retired}` }); },
    (item) => { item.filesystemPaths.copiedPaths.push({ sourcePath: '/app/data/other', archivePath: 'paths/app/data/other' }); },
    (item) => { item.filesystemPaths.copiedPaths = item.filesystemPaths.copiedPaths.filter(({ sourcePath }) => sourcePath !== '/runtime-bindings'); }
  ]) {
    const item = structuredClone(value); mutate(item);
    assert.throws(() => validateProductionManifest(item, expected, pinManifest(expected, item)));
  }
});

test('PostgreSQL logical copy is identifier-safe, duplicate-preserving and stable byte framed', () => {
  assert.match(postgresCopyQuery({ schema: 'public', name: 'CaseSensitive' }), /FROM ONLY "public"\."CaseSensitive"/u);
  assert.match(postgresCopyQuery({ schema: 'whatsmeow', name: 'sessions' }), /COLLATE "C".*FORMAT text/u);
  assert.throws(() => postgresCopyQuery({ schema: 'public', name: 'x";SELECT 1' }));
  for (const value of ['../x', '/x', 'x//y', 'x\\y', 'x\nsecret']) assert.throws(() => safeRelativePath(value));
});

test('Redis logical values ignore hash/set layout but preserve type, order, framing and binary bytes', () => {
  const b = (...values) => values.map((value) => Buffer.from(value));
  assert.equal(redisValueSha256('set', b('a', 'b')), redisValueSha256('set', b('b', 'a')));
  assert.equal(redisValueSha256('hash', b('f1', 'v1', 'f2', 'v2')), redisValueSha256('hash', b('f2', 'v2', 'f1', 'v1')));
  assert.notEqual(redisValueSha256('list', b('a', 'b')), redisValueSha256('list', b('b', 'a')));
  assert.notEqual(redisValueSha256('list', b('ab', 'c')), redisValueSha256('list', b('a', 'bc')));
  assert.notEqual(redisValueSha256('string', [Buffer.from([255])]), redisValueSha256('string', [Buffer.from([254])]));
  assert.throws(() => redisValueSha256('module', []));
});

test('Redis absolute expiration survives restore without extending a deadline or excusing a missing live key', () => {
  const expected = { type: 'string', valueSha256: digest, expiresAtMs: 2000 };
  assert.equal(validateRedisObservation(expected, { ...expected }, 1500), 'matched');
  assert.equal(validateRedisObservation(expected, null, 2000), 'expired-since-capture');
  assert.throws(() => validateRedisObservation(expected, null, 1999));
  assert.throws(() => validateRedisObservation({ ...expected, expiresAtMs: null }, null, 999999));
  assert.throws(() => validateRedisObservation(expected, { ...expected, expiresAtMs: 3000 }, 1500));
  assert.throws(() => validateRedisObservation(expected, { ...expected, valueSha256: '0'.repeat(64) }, 1500));
});

function streamFixture() {
  const b = (value) => Buffer.from(value);
  const pairs = (value) => Object.entries(value).flatMap(([key, item]) => [b(key), item]);
  const entries = [[b('1000-0'), [b('field'), b('value')]]];
  const pending = [[b('1000-0'), b('consumer'), 1001, 2]];
  const consumer = pairs({ name: b('consumer'), 'seen-time': 1002, 'active-time': 1001, 'pel-count': 1,
    pending: [[b('1000-0'), 1001, 2]] });
  const group = pairs({ name: b('group'), 'last-delivered-id': b('1000-0'), 'entries-read': 1, lag: 0,
    'pel-count': 1, pending, consumers: [consumer] });
  const full = pairs({ length: 1, 'radix-tree-keys': 1, 'radix-tree-nodes': 2, 'last-generated-id': b('1000-0'),
    'max-deleted-entry-id': b('0-0'), 'entries-added': 1, 'recorded-first-entry-id': b('1000-0'), entries, groups: [group] });
  return { full, entries, pending, consumer, group };
}
function field(list, name, value) { list[list.findIndex((item) => Buffer.isBuffer(item) && item.toString() === name) + 1] = value; }

test('Redis streams include full entries, logical cursors, consumer ownership and complete pending delivery state', () => {
  const fixture = streamFixture();
  const original = redisStreamValueSha256(fixture.full, fixture.entries);
  field(fixture.full, 'radix-tree-nodes', 999);
  field(fixture.consumer, 'seen-time', 999999);
  field(fixture.consumer, 'active-time', 999999);
  assert.equal(redisStreamValueSha256(fixture.full, fixture.entries), original);
  field(fixture.group, 'last-delivered-id', Buffer.from('1001-0'));
  assert.notEqual(redisStreamValueSha256(fixture.full, fixture.entries), original);
  const changed = streamFixture();
  changed.pending[0][3] = 3;
  assert.throws(() => redisStreamValueSha256(changed.full, changed.entries), /ownership differs/u);
  field(changed.group, 'pel-count', 2);
  assert.throws(() => redisStreamValueSha256(changed.full, changed.entries), /Truncated/u);
  assert.throws(() => redisStreamValueSha256(streamFixture().full, []), /Incomplete/u);
  const missingConsumer = streamFixture();
  field(missingConsumer.group, 'consumers', []);
  assert.throws(() => redisStreamValueSha256(missingConsumer.full, missingConsumer.entries), /ownership differs/u);
});

test('private staging consumes independent pins and leaves original bytes unchanged', { skip: process.platform !== 'linux' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wabp-production-stage-test-'));
  try {
    await chmod(root, 0o700);
    const expected = expectations();
    const archive = Buffer.from('synthetic archive copy test, not a PostgreSQL backup');
    expected.archive.sha256 = sha256(archive);
    const expectedBytes = Buffer.from(JSON.stringify(expected));
    await writeFile(path.join(root, 'archive'), archive, { mode: 0o600 });
    await writeFile(path.join(root, 'expectations'), expectedBytes, { mode: 0o600 });
    const output = path.join(root, 'output');
    await mkdir(output, { mode: 0o700 });
    await assert.rejects(stageProductionArchive(path.join(root, 'archive'), path.join(root, 'expectations'), '0'.repeat(64), output));
    assert.deepEqual(await readdir(output), []);
    const staged = await stageProductionArchive(path.join(root, 'archive'), path.join(root, 'expectations'), sha256(expectedBytes), output);
    assert.deepEqual(await readFile(staged), archive);
    assert.deepEqual(await readFile(path.join(root, 'archive')), archive);
    assert.deepEqual(await readFile(path.join(root, 'expectations')), expectedBytes);
    const fifo = path.join(root, 'pipe');
    assert.equal(spawnSync('mkfifo', ['--mode=600', fifo]).status, 0);
    const fifoOutput = path.join(root, 'fifo-output');
    await mkdir(fifoOutput, { mode: 0o700 });
    const rejected = spawnSync(process.execPath, [path.join(scripts, 'stage-production-archive.mjs'),
      path.join(root, 'archive'), fifo, sha256(expectedBytes), fifoOutput], { timeout: 3000, encoding: 'utf8' });
    assert.equal(rejected.error, undefined, 'FIFO must reject promptly without blocking its opener');
    assert.equal(rejected.status, 1);
    assert.deepEqual(await readdir(fifoOutput), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('real Linux tar preflight validates before extraction and rejects traversal, devices, hardlinks and symlink ancestors',
  { skip: process.platform !== 'linux' }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wabp-production-tar-test-'));
    try {
      await chmod(root, 0o700);
      const python = `import io,tarfile,sys\np=sys.argv[1]\ncase=sys.argv[2]\nwith tarfile.open(p,'w:gz') as t:\n d=tarfile.TarInfo('backup-2026');d.type=tarfile.DIRTYPE;t.addfile(d)\n m=tarfile.TarInfo('backup-2026/manifest.json');m.size=2;t.addfile(m,io.BytesIO(b'{}'))\n if case!='valid':\n  x=tarfile.TarInfo('backup-2026/link')\n  if case=='traversal':x.name='../outside';x.size=1;t.addfile(x,io.BytesIO(b'x'))\n  elif case=='device':x.type=tarfile.CHRTYPE;t.addfile(x)\n  elif case=='hardlink':x.type=tarfile.LNKTYPE;x.linkname='backup-2026/manifest.json';t.addfile(x)\n  elif case=='escape':x.type=tarfile.SYMTYPE;x.linkname='../../outside';t.addfile(x)\n  elif case=='ancestor':\n   x.type=tarfile.SYMTYPE;x.linkname='manifest.json';t.addfile(x)\n   y=tarfile.TarInfo('backup-2026/link/payload');y.size=1;t.addfile(y,io.BytesIO(b'x'))\n`;
      for (const variant of ['valid', 'traversal', 'device', 'hardlink', 'escape', 'ancestor']) {
        const archive = path.join(root, `${variant}.tar.gz`);
        const generated = spawnSync('python3', ['-c', python, archive, variant]);
        assert.equal(generated.status, 0);
        const output = path.join(root, variant);
        await mkdir(output, { mode: 0o700 });
        const extracted = spawnSync('python3', [path.join(scripts, 'extract-production-archive.py'), archive,
          output, 'backup-2026', sha256('{}')]);
        assert.equal(extracted.status, variant === 'valid' ? 0 : 1, variant);
        if (variant !== 'valid') assert.deepEqual(await readdir(output), []);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

test('complete synthetic production input runs actual stage/extraction/manifest/mode verification without Docker',
  { skip: process.platform !== 'linux' }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wabp-production-complete-test-'));
    try {
      await chmod(root, 0o700);
      const expected = expectations();
      const value = manifest(expected);
      const manifestBytes = pinManifest(expected, value);
      const backupRoot = path.join(root, expected.archive.backupId);
      await mkdir(backupRoot, { mode: 0o700 });
      for (const entry of value.files.filter((item) => item.type === 'directory').sort((a, b) => a.path.length - b.path.length)) {
        await mkdir(path.join(backupRoot, entry.path), { mode: entry.mode });
      }
      for (const entry of value.files.filter((item) => item.type === 'file')) {
        await writeFile(path.join(backupRoot, entry.path), 'fixture', { mode: entry.mode });
      }
      await writeFile(path.join(backupRoot, 'manifest.json'), manifestBytes, { mode: 0o600 });
      const archive = path.join(root, 'input.tar.gz');
      assert.equal(spawnSync('tar', ['-czf', archive, '-C', root, expected.archive.backupId]).status, 0);
      await chmod(archive, 0o600);
      expected.archive.sha256 = sha256(await readFile(archive));
      const expectationBytes = Buffer.from(JSON.stringify(expected));
      const expectationPath = path.join(root, 'expected.json');
      await writeFile(expectationPath, expectationBytes, { mode: 0o600 });
      const output = path.join(root, 'output');
      await mkdir(output, { mode: 0o700 });
      const staged = spawnSync(process.execPath, [path.join(scripts, 'stage-production-archive.mjs'),
        archive, expectationPath, sha256(expectationBytes), output], { encoding: 'utf8' });
      assert.equal(staged.status, 0, staged.stderr);
      assert.equal(staged.stdout.trim(), expected.provenance.cutoverId);
      const evidence = JSON.parse(await readFile(path.join(output, 'artifact-verification.json')));
      assert.equal(evidence.mode, 'production-archive');
      assert.equal(evidence.archiveSha256, expected.archive.sha256);
      assert.equal(evidence.manifestFileCount, value.files.length);
      assert.equal(evidence.sourceCaptureObserved, false);
      assert.equal(evidence.expectationsSha256, sha256(expectationBytes));
      assert.equal(evidence.permissionContract, 'manifest-v3-exact-posix-mode');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

test('offline Compose invocation survives clearing inherited context and Compose overrides',
  { skip: process.platform !== 'linux' }, async () => {
    const run = (await readFile(path.join(scripts, '../run.sh'), 'utf8')).replace(/\r\n/gu, '\n');
    const assignment = run.match(/^REHEARSAL_COMPOSE_FILE=.*$/mu)?.[0];
    const clearOverrides = run.match(/^\s+unset DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROFILES$/mu)?.[0];
    const composeFunction = run.match(/^compose\(\) \{\n[\s\S]*?^\}/mu)?.[0];
    assert.ok(assignment && clearOverrides && composeFunction);
    const result = spawnSync('bash', ['-c', `set -Eeuo pipefail
SCRIPT_DIR=/fixture
PROJECT=isolated-fixture
COMPOSE_FILE=/unreviewed/compose.yaml
COMPOSE_PROFILES=unreviewed
DOCKER_CONTEXT=unreviewed-remote
${assignment}
${clearOverrides}
${composeFunction}
docker() {
  [[ ! -v COMPOSE_FILE && ! -v COMPOSE_PROFILES && ! -v DOCKER_CONTEXT ]] || return 41
  printf '%s\\n' "$@"
}
compose config`], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), ['compose', '--env-file', '/dev/null',
      '--file', '/fixture/compose.yaml', '--project-name', 'isolated-fixture', 'config']);
  });

test('offline branch validates before Docker mutation, skips seeding/migrations, and enforces labels and local-only target', async () => {
  const run = await readFile(path.join(scripts, '../run.sh'), 'utf8');
  const compose = await readFile(path.join(scripts, '../compose.yaml'), 'utf8');
  assert.ok(run.indexOf('stage-production-archive.mjs') < run.indexOf('CLEANUP_ARMED=1'));
  assert.match(run, /DOCKER_HOST=unix:\/\/\/var\/run\/docker.sock/u);
  assert.match(run, /if \[\[ \$\{WABP_REHEARSAL_MODE\} == fixture \]\]; then\s+echo "\[2\/9\]/u);
  assert.match(run, /if \[\[ \$\{WABP_REHEARSAL_MODE\} == fixture \]\]; then\s+compose --profile rehearsal run --rm migrate/u);
  assert.match(run, /assert_project_resource_labels \|\| return 1/u);
  assert.match(compose, /de\.topomare\.rehearsal\.cutover/u);
  assert.doesNotMatch(compose, /docker\.sock|network_mode: host|external: true|\n\s+ports:/u);
  if (process.platform === 'linux') {
    // Execute the actual ownership preflight with a rejecting Docker function;
    // a CLI/read failure is never interpreted as an empty, safe resource set.
    const check = run.match(/^assert_project_resource_labels\(\) \{\n[\s\S]*?^\}/mu)?.[0];
    assert.ok(check);
    const result = spawnSync('bash', ['-c', `set -Eeuo pipefail\nPROJECT=fixture\n${check}\ndocker() { return 42; }\nif assert_project_resource_labels; then exit 99; fi`]);
    assert.equal(result.status, 0);
  }
});
