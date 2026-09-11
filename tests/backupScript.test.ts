import { chmod, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..');
const backupScript = path.join(repoRoot, 'scripts', 'backup.mjs');
const backupExtractor = path.join(repoRoot, 'tests', 'helpers', 'extract-synthetic-backup.py');

describe('backup script', () => {
  it.each([
    ['0', 16, 0],
    ['', 14, 2]
  ] as const)('applies retention %j without changing the ordinary default', async (retention, retained, removed) => {
    const fixture = await createFixture();
    try {
      const backupRoot = path.join(fixture.root, 'backups');
      await mkdir(backupRoot, { mode: 0o700 });
      const oldArchives = Array.from({ length: 15 }, (_, index) => `backup-old-${index}.tar.gz`);
      for (const [index, archive] of oldArchives.entries()) {
        await writeFile(path.join(backupRoot, archive), `old archive ${index}`, { mode: 0o600 });
        await writeFile(path.join(backupRoot, `${archive}.sha256`), `old checksum ${index}`, { mode: 0o600 });
        await utimes(path.join(backupRoot, archive), 1_700_000_000 + index, 1_700_000_000 + index);
      }
      const result = runBackup(fixture, 'postgresql://backup_user:backup-pass@localhost:5432/backup_db', {
        BACKUP_RETENTION_COUNT: retention
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout) as { pruned: string[] };
      expect(output.pruned).toEqual(oldArchives.slice(0, removed).reverse().map((archive) => path.join(backupRoot, archive)));
      const files = await readdir(backupRoot);
      expect(files.filter((file) => file.endsWith('.tar.gz'))).toHaveLength(retained);
      expect(files.filter((file) => file.endsWith('.tar.gz.sha256'))).toHaveLength(retained);
      for (const [index, archive] of oldArchives.entries()) {
        if (index < removed) {
          expect(existsSync(path.join(backupRoot, archive))).toBe(false);
          expect(existsSync(path.join(backupRoot, `${archive}.sha256`))).toBe(false);
        } else {
          expect(await readFile(path.join(backupRoot, archive), 'utf8')).toBe(`old archive ${index}`);
          expect(await readFile(path.join(backupRoot, `${archive}.sha256`), 'utf8')).toBe(`old checksum ${index}`);
        }
      }
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it('validates bounded synthetic extraction without GNU tar or relaxed host isolation', () => {
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [
      '-I', '-B', '-S', path.join(repoRoot, 'tests', 'helpers', 'extract-synthetic-backup.test.py')
    ], { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('Ran 15 tests');
    if (process.platform !== 'win32') expect(result.stderr).not.toContain('skipped');
  });

  it('validates protected native credential contracts with synthetic inputs', () => {
    const result = spawnSync(process.execPath, [
      '--test', path.join(repoRoot, 'scripts/tests/native-backup-credentials.test.mjs')
    ], { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(0);
  });

  it('omits optional extension selectors when the authoritative database has none', async () => {
    const fixture = await createFixture();
    const databaseUrl = 'postgresql://backup_user:backup-pass@localhost:5432/backup_db?schema=public';

    const result = runBackup(fixture, databaseUrl);

    expect(result.status).toBe(0);
    const pgDump = (await readFakeCalls(fixture))
      .filter((call) => call.command === 'pg_dump' && call.args.includes('--format=custom'));
    expect(pgDump).toHaveLength(1);
    expect(pgDump[0]?.args.slice(0, 4)).toEqual([
      '--format=custom',
      '--compress=9',
      '--no-owner',
      '--no-privileges'
    ]);
    expect(pgDump[0]?.args[4]).toMatch(
      /--file=.*[\\/]databases[\\/]postgres[\\/]platform\.pgdump$/
    );
    expect(pgDump[0]?.args.slice(5)).toEqual([
      '--schema=public',
      'service=wabp_backup'
    ]);
    const { manifest } = await extractBackup(fixture, result);
    expect(manifest.databases.postgres.dumps[0]).toMatchObject({
      id: 'platform',
      extensions: []
    });
  });

  it('selects and records only extensions actually installed in the authoritative database', async () => {
    const fixture = await createFixture();
    const databaseUrl = 'postgresql://backup_user:backup-pass@localhost:5432/backup_db?schema=public';

    const result = runBackup(fixture, databaseUrl, {
      BACKUP_FAKE_POSTGRES_EXTENSIONS: 'pg_trgm'
    });

    expect(result.status).toBe(0);
    const pgDump = (await readFakeCalls(fixture))
      .find((call) => call.command === 'pg_dump' && call.args.includes('--format=custom'));
    expect(pgDump?.args.slice(5)).toEqual([
      '--schema=public',
      '--extension=pg_trgm',
      'service=wabp_backup'
    ]);
    const { manifest } = await extractBackup(fixture, result);
    expect(manifest.databases.postgres.dumps[0]).toMatchObject({
      id: 'platform',
      extensions: ['pg_trgm']
    });
  });

  it('fails closed when the authoritative extension inventory cannot be queried', async () => {
    const fixture = await createFixture();
    const databaseUrl = 'postgresql://backup_user:backup-pass@localhost:5432/backup_db?schema=public';

    const result = runBackup(fixture, databaseUrl, {
      BACKUP_FAKE_EXTENSION_QUERY_EXIT: '1'
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unable to enumerate installed PostgreSQL extensions');
    const calls = await readFakeCalls(fixture);
    expect(calls.some((call) => call.command === 'pg_dump')).toBe(false);
  });

  it('withholds native diagnostics including raw passwords and token-like query params', async () => {
    const fixture = await createFixture();
    const databaseUrl =
      'postgresql://backup_user:super-secret@localhost:5432/backup_db?schema=public&token=top-secret';

    const result = runBackup(fixture, databaseUrl, {
      BACKUP_FAKE_PG_DUMP_EXIT: '1',
      BACKUP_FAKE_PG_DUMP_STDERR: `failed for ${databaseUrl}; bare super-secret and top-secret`
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Native backup pg_dump failed');
    expect(result.stderr).not.toContain('postgresql://');
    expect(result.stderr).not.toContain('super-secret');
    expect(result.stderr).not.toContain('top-secret');
  });

  it('refuses malformed DATABASE_URL without exposing it or invoking native commands', async () => {
    const fixture = await createFixture();
    const malformedUrl = 'not a postgres url password=synthetic-secret';

    const result = runBackup(fixture, malformedUrl);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unsupported native backup connection');
    expect(result.stderr).not.toContain(malformedUrl);
    expect(result.stderr).not.toContain('synthetic-secret');
    expect(existsSync(fixture.argsPath)).toBe(false);
  });

  it.each(['psql', 'redis-cli'] as const)('withholds %s failure output and publishes no archive', async (command) => {
    const fixture = await createFixture();
    try {
      const result = runBackup(fixture, 'postgresql://backup_user:backup-pass@localhost:5432/backup_db', {
        BACKUP_INCLUDE_REDIS: 'true',
        REDIS_URL: 'rediss://:redis-secret@localhost:6380/2',
        ...(command === 'psql' ? {
          BACKUP_FAKE_EXTENSION_QUERY_EXIT: '1',
          BACKUP_FAKE_EXTENSION_QUERY_STDERR: 'bare backup-pass sslpassword=key-secret'
        } : {
          BACKUP_FAKE_REDIS_EXIT: '1',
          BACKUP_FAKE_REDIS_STDERR: 'bare redis-secret'
        })
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Native backup ${command} failed`);
      for (const secret of ['backup-pass', 'redis-secret', 'key-secret', 'sslpassword']) {
        expect(result.stderr).not.toContain(secret);
      }
      expect(await readdir(path.join(fixture.root, 'backups'))).toEqual([]);
      for (const call of await readFakeCalls(fixture)) {
        if (call.service) expect(existsSync(path.dirname(call.service.path))).toBe(false);
      }
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it.each([
    '/app/backups',
    '/app/logs',
    '/app/output',
    '/app/tmp',
    '/app/data/plugin-databases',
    '/app/data/tailscale-state'
  ])('rejects non-authoritative filesystem authority %s even when absent', async (forbiddenPath) => {
    const fixture = await createFixture();
    const result = runBackup(
      fixture,
      'postgresql://backup_user:backup-pass@localhost:5432/backup_db?schema=public',
      { BACKUP_INCLUDE_PATHS: forbiddenPath }
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must not include non-authoritative, retired, or separately snapshotted state');
  });

  it('captures Postgres, whatsmeow Postgres, Redis, plugin SQLite, manifests, and checksums', async () => {
    const fixture = await createFixture();
    const pluginDatabasePath = path.join(
      fixture.pluginDatabaseDir,
      'profile-a',
      'official.community-events',
      'events.sqlite'
    );
    await createSqliteDatabase(pluginDatabasePath);
    const retainedMediaDir = path.join(fixture.mediaDir, 'gallery', 'profile-a');
    const retainedMediaPath = path.join(retainedMediaDir, 'original.jpg');
    await mkdir(retainedMediaDir, { recursive: true, mode: 0o700 });
    await writeFile(retainedMediaPath, 'retained-media', { mode: 0o600 });
    await chmod(retainedMediaDir, 0o750);
    await chmod(retainedMediaPath, 0o640);

    const result = runBackup(fixture, 'postgresql://backup_user:backup-pass@localhost:5432/backup_db?schema=public', {
      BACKUP_INCLUDE_REDIS: 'true',
      BACKUP_INCLUDE_PLUGIN_SQLITE: 'true',
      BACKUP_INCLUDE_WHATSMEOW_POSTGRES: 'true',
      BACKUP_FAKE_SCHEMA_EXISTS: '1',
      BACKUP_FAKE_POSTGRES_EXTENSIONS: 'pg_trgm',
      WA_WHATSMEOW_STORE_DSN: 'postgresql://backup_user:backup-pass@localhost:5432/backup_db?schema=whatsmeow',
      REDIS_URL: 'rediss://:redis-secret@localhost:6380/2'
    });

    expect(result.status, result.stderr).toBe(0);
    const calls = await readFakeCalls(fixture);
    const pgDumpCalls = calls.filter((call) => call.command === 'pg_dump' && call.args.includes('--format=custom'));
    expect(pgDumpCalls.map((call) => call.args.at(-2))).toEqual(['--extension=pg_trgm', '--schema=whatsmeow']);
    expect(calls.some((call) => call.command === 'redis-cli' && call.args.includes('--tls'))).toBe(true);
    for (const call of calls.filter((entry) => !entry.args.includes('--version'))) {
      expect(JSON.stringify(call.args)).not.toContain('backup-pass');
      expect(JSON.stringify(call.args)).not.toContain('redis-secret');
      expect(call.appUrlsInherited).toBe(false);
      if (call.command === 'redis-cli') {
        expect(call.redisAuth).toBe('redis-secret');
        expect(call.args).toContain('rediss://localhost:6380/2');
      } else {
        expect(call.service?.contents).toContain('password=backup-pass\n');
        expect(call.service?.contents).not.toContain('schema=');
        expect(call.service?.links).toBe(1);
        if (process.platform !== 'win32') expect(call.service?.mode).toBe(0o600);
        expect(existsSync(call.service!.path)).toBe(false);
        expect(existsSync(path.dirname(call.service!.path))).toBe(false);
      }
    }

    const { manifest, output, rootDir } = await extractBackup(fixture, result);
    expect(output.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(existsSync(output.checksumPath)).toBe(true);
    expect(manifest.databases.postgres.dumps).toMatchObject([
      {
        id: 'platform',
        included: true,
        schema: 'public',
        extensions: ['pg_trgm'],
        archivePath: 'databases/postgres/platform.pgdump'
      },
      {
        id: 'whatsmeow',
        included: true,
        schema: 'whatsmeow',
        extensions: [],
        archivePath: 'databases/postgres/whatsmeow.pgdump'
      }
    ]);
    expect(manifest.databases.redis).toMatchObject({
      included: true,
      archivePath: 'databases/redis/dump.rdb'
    });
    expect(manifest.databases.pluginSqlite.databases).toMatchObject([
      {
        archivePath: 'databases/plugin-sqlite/profile-a/official.community-events/events.sqlite',
        consistency: 'sqlite vacuum into'
      }
    ]);
    expect(manifest.files.some((entry: { path: string }) => entry.path === 'databases/redis/dump.rdb')).toBe(true);
    expect(manifest.backupVersion).toBe(3);
    expect(manifest.files).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: expect.stringMatching(/paths\/.+\/gallery\/profile-a$/),
        type: 'directory',
        mode: process.platform === 'win32' ? 0o666 : 0o750
      }),
      expect.objectContaining({
        path: expect.stringMatching(/paths\/.+\/gallery\/profile-a\/original\.jpg$/),
        type: 'file',
        mode: process.platform === 'win32' ? 0o666 : 0o640
      })
    ]));
    expect(existsSync(path.join(rootDir, 'databases/plugin-sqlite/profile-a/official.community-events/events.sqlite'))).toBe(true);
    expect((await stat(path.join(rootDir, ...manifest.files.find(
      (entry: { path: string }) => entry.path.endsWith('/gallery/profile-a/original.jpg')
    ).path.split('/')))).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o640);
  });
});

interface Fixture {
  root: string;
  binDir: string;
  argsPath: string;
  mediaDir: string;
  pluginDatabaseDir: string;
}

interface FakeCall {
  command: string;
  args: string[];
  appUrlsInherited: boolean;
  redisAuth?: string;
  service?: { contents: string; path: string; mode: number; links: number };
}

async function createFixture(): Promise<Fixture> {
  const root = await rmSafe(path.join(os.tmpdir(), `backup-script-${Date.now()}-${Math.random().toString(16).slice(2)}`));
  await mkdir(root, { mode: 0o700 });
  const binDir = path.join(root, 'bin');
  const mediaDir = path.join(root, 'media-storage');
  const pluginDatabaseDir = path.join(root, 'plugin-databases');
  const argsPath = path.join(root, 'fake-command-calls.json');
  await mkdir(binDir, { recursive: true });
  await mkdir(mediaDir, { recursive: true });
  await mkdir(pluginDatabaseDir, { recursive: true });
  await installFakeCommand(binDir, 'pg_dump', fakePgDumpScript());
  await installFakeCommand(binDir, 'psql', fakePsqlScript());
  await installFakeCommand(binDir, 'redis-cli', fakeRedisCliScript());
  return { root, binDir, argsPath, mediaDir, pluginDatabaseDir };
}

function runBackup(
  fixture: Fixture,
  databaseUrl: string,
  extraEnv: Record<string, string> = {}
) {
  return spawnSync(process.execPath, [backupScript, '--reason=test'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      BOT_ENV_FILE: path.join(fixture.root, 'missing.env'),
      DATABASE_URL: databaseUrl,
      REDIS_URL: 'redis://redis:6379',
      PGSERVICE: '',
      PGSERVICEFILE: '',
      PGPASSWORD: '',
      REDISCLI_AUTH: '',
      PLUGIN_DATABASE_DIR: fixture.pluginDatabaseDir,
      BACKUP_DIR: path.join(fixture.root, 'backups'),
      BACKUP_INCLUDE_PATHS: fixture.mediaDir,
      BACKUP_RETENTION_COUNT: '10',
      BACKUP_INCLUDE_REDIS: 'false',
      BACKUP_INCLUDE_PLUGIN_SQLITE: 'false',
      BACKUP_INCLUDE_WHATSMEOW_POSTGRES: 'false',
      BACKUP_FAKE_ARGS_PATH: fixture.argsPath,
      PATH: `${fixture.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      ...(process.platform === 'win32' ? {
        BACKUP_PG_DUMP_COMMAND_JSON: JSON.stringify([
          process.execPath, path.join(fixture.binDir, 'pg_dump.cjs')
        ]),
        BACKUP_PSQL_COMMAND_JSON: JSON.stringify([
          process.execPath, path.join(fixture.binDir, 'psql.cjs')
        ]),
        BACKUP_REDIS_CLI_COMMAND_JSON: JSON.stringify([
          process.execPath, path.join(fixture.binDir, 'redis-cli.cjs')
        ])
      } : {}),
      ...extraEnv
    }
  });
}

async function installFakeCommand(binDir: string, name: string, source: string): Promise<void> {
  if (process.platform === 'win32') {
    const sourcePath = path.join(binDir, `${name}.cjs`);
    const commandPath = path.join(binDir, `${name}.cmd`);
    await writeFile(sourcePath, source, 'utf8');
    await writeFile(commandPath,
      `@"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`, 'utf8');
    return;
  }
  const commandPath = path.join(binDir, name);
  await writeFile(commandPath, source, 'utf8');
  await chmod(commandPath, 0o755);
}

async function readFakeCalls(fixture: Fixture): Promise<FakeCall[]> {
  return JSON.parse(await readFile(fixture.argsPath, 'utf8')) as FakeCall[];
}

async function extractBackup(fixture: Fixture, result: ReturnType<typeof runBackup>) {
  const output = JSON.parse(result.stdout) as {
    archivePath: string;
    archiveSha256: string;
    checksumPath: string;
  };
  const extractDir = path.join(fixture.root, 'extract');
  await mkdir(extractDir, { mode: 0o700 });
  const backupRoot = path.basename(output.archivePath, '.tar.gz');
  const extraction = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [
    '-I', '-B', '-S', backupExtractor, output.archivePath, extractDir, backupRoot, output.archiveSha256
  ], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true
  });
  expect(extraction.error, 'synthetic archive extractor must start and finish').toBeUndefined();
  expect(extraction.signal).toBeNull();
  expect(extraction.status, extraction.stderr).toBe(0);
  expect(JSON.parse(extraction.stdout)).toMatchObject({
    archiveSha256: output.archiveSha256, posixModesVerified: process.platform !== 'win32'
  });
  const rootDir = path.join(extractDir, backupRoot);
  const manifest = JSON.parse(await readFile(path.join(rootDir, 'manifest.json'), 'utf8'));
  return { manifest, output, rootDir };
}

async function createSqliteDatabase(filePath: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const sqlite = await import('node:sqlite') as unknown as {
    DatabaseSync: new (location: string) => {
      exec(sql: string): void;
      close(): void;
    };
  };
  const db = new sqlite.DatabaseSync(filePath);
  try {
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, title TEXT NOT NULL);');
    db.exec("INSERT INTO events (title) VALUES ('backup test');");
  } finally {
    db.close();
  }
}

function fakeCommandScript(command: string, body: string): string {
  return `#!/usr/bin/env node
const { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const callsPath = process.env.BACKUP_FAKE_ARGS_PATH;
function record() {
  if (!callsPath) return;
  const calls = existsSync(callsPath) ? JSON.parse(readFileSync(callsPath, 'utf8')) : [];
  const servicePath = process.env.PGSERVICEFILE;
  const service = servicePath ? {
    path: servicePath, contents: readFileSync(servicePath, 'utf8'),
    mode: statSync(servicePath).mode & 0o777, links: statSync(servicePath).nlink
  } : undefined;
  calls.push({ command: ${JSON.stringify(command)}, args: process.argv.slice(2), service,
    redisAuth: process.env.REDISCLI_AUTH,
    appUrlsInherited: ['DATABASE_URL', 'REDIS_URL', 'WA_WHATSMEOW_STORE_DSN'].some((key) => Boolean(process.env[key])) });
  writeFileSync(callsPath, JSON.stringify(calls));
}
record();
${body}
`;
}

function fakePgDumpScript(): string {
  return fakeCommandScript('pg_dump', `
if (process.argv.includes('--version')) {
  writeFileSync(1, 'pg_dump (PostgreSQL) 16.9\\n');
  process.exit(0);
}
if (process.env.BACKUP_FAKE_PG_DUMP_STDERR) {
  writeFileSync(2, process.env.BACKUP_FAKE_PG_DUMP_STDERR);
}
if (process.env.BACKUP_FAKE_PG_DUMP_EXIT) {
  process.exit(Number(process.env.BACKUP_FAKE_PG_DUMP_EXIT));
}
const fileArg = process.argv.slice(2).find((arg) => arg.startsWith('--file='));
if (fileArg) {
  const filePath = fileArg.slice('--file='.length);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, 'PGDMP fake dump\\n');
}
`);
}

function fakePsqlScript(): string {
  return fakeCommandScript('psql', `
if (process.argv.includes('--version')) {
  writeFileSync(1, 'psql (PostgreSQL) 16.9\\n');
  process.exit(0);
}
const commandIndex = process.argv.indexOf('--command');
const query = commandIndex === -1 ? '' : process.argv[commandIndex + 1] || '';
if (query.includes('pg_catalog.pg_extension')) {
  if (process.env.BACKUP_FAKE_EXTENSION_QUERY_EXIT) {
    writeFileSync(2, process.env.BACKUP_FAKE_EXTENSION_QUERY_STDERR || 'extension inventory failed\\n');
    process.exit(Number(process.env.BACKUP_FAKE_EXTENSION_QUERY_EXIT));
  }
  const extensions = (process.env.BACKUP_FAKE_POSTGRES_EXTENSIONS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (extensions.length > 0) writeFileSync(1, extensions.join('\\n') + '\\n');
  process.exit(0);
}
if (process.env.BACKUP_FAKE_PSQL_EXIT) {
  process.exit(Number(process.env.BACKUP_FAKE_PSQL_EXIT));
}
writeFileSync(1, process.env.BACKUP_FAKE_SCHEMA_EXISTS === '0' ? '' : '1\\n');
`);
}

function fakeRedisCliScript(): string {
  return fakeCommandScript('redis-cli', `
if (process.argv.includes('--version')) {
  writeFileSync(1, 'redis-cli 7.0.15\\n');
  process.exit(0);
}
if (process.env.BACKUP_FAKE_REDIS_STDERR) {
  writeFileSync(2, process.env.BACKUP_FAKE_REDIS_STDERR);
}
if (process.env.BACKUP_FAKE_REDIS_EXIT) {
  process.exit(Number(process.env.BACKUP_FAKE_REDIS_EXIT));
}
const rdbIndex = process.argv.indexOf('--rdb');
if (rdbIndex !== -1 && process.argv[rdbIndex + 1]) {
  const filePath = process.argv[rdbIndex + 1];
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, 'REDIS0009fake dump\\n');
}
`);
}

async function rmSafe(target: string): Promise<string> {
  await rm(target, { recursive: true, force: true });
  return target;
}
