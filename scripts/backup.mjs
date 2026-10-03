#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
  cpSync,
  createReadStream,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { loadSelectedEnv } from './operator-console-lib.mjs';
import { captureBackupEntryMode } from './lib/backup-entry-mode-contract.mjs';
import { normalizePostgresExtensionNames } from './lib/postgres-extension-contract.mjs';
import { redisAuthentication, withPostgresCredentials } from './lib/backup-native-credentials.mjs';

const DEFAULT_BACKUP_DIR = '/app/backups';
const DEFAULT_RETENTION_COUNT = 14;
const DEFAULT_INCLUDE_PATHS = [
  '/app/data/wwebjs_auth',
  '/app/data/baileys_auth',
  '/app/data/operator-console-whatsapp-web',
  '/app/data/media-storage',
  '/app/data/plugin-installations',
  '/runtime-bindings'
].join(',');
const DEFAULT_PLUGIN_DATABASE_DIR = '/app/data/plugin-databases';
const FORBIDDEN_FILESYSTEM_INCLUDE_ROOTS = [
  '/app/backups',
  '/app/logs',
  '/app/output',
  '/app/tmp',
  '/app/data/plugin-databases',
  '/app/data/tailscale-state'
].map((entry) => resolve(entry));
const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '..');
const require = createRequire(import.meta.url);

const envContext = loadSelectedEnv(repoRoot);

function parseArgs(argv) {
  const args = {
    reason: 'manual',
    includePostgres: true,
    includeWhatsmeowPostgres: true,
    includeRedis: true,
    includePluginSqlite: true,
    includePaths: true
  };

  for (const arg of argv) {
    if (arg === '--skip-db' || arg === '--skip-postgres') {
      args.includePostgres = false;
      args.includeWhatsmeowPostgres = false;
      continue;
    }
    if (arg === '--skip-whatsmeow-postgres') {
      args.includeWhatsmeowPostgres = false;
      continue;
    }
    if (arg === '--skip-redis') {
      args.includeRedis = false;
      continue;
    }
    if (arg === '--skip-plugin-sqlite') {
      args.includePluginSqlite = false;
      continue;
    }
    if (arg === '--skip-paths') {
      args.includePaths = false;
      continue;
    }

    const [key, value] = arg.split('=', 2);
    if (key === '--reason' && value) {
      args.reason = value;
    }
  }

  return args;
}

function timestamp() {
  return new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
}

function integerEnv(name, fallback) {
  const value = process.env[name];
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }

  return parsed;
}

function booleanEnv(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  throw new Error(`${name} must be a boolean value`);
}

function splitList(value) {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const commandEnvironment = Object.freeze({
  pg_dump: 'BACKUP_PG_DUMP_COMMAND_JSON',
  psql: 'BACKUP_PSQL_COMMAND_JSON',
  'redis-cli': 'BACKUP_REDIS_CLI_COMMAND_JSON'
});

function commandInvocation(name, args) {
  const raw = process.env[commandEnvironment[name]];
  if (!raw) return { command: name, args };
  let configured;
  try {
    configured = JSON.parse(raw);
  } catch {
    throw new Error(`${commandEnvironment[name]} must be a JSON string array`);
  }
  if (!Array.isArray(configured) || configured.length === 0 ||
      configured.some((entry) => typeof entry !== 'string' || entry.length === 0 ||
        entry.includes('\0') || /[\r\n]/u.test(entry)) ||
      !isAbsolute(configured[0])) {
    throw new Error(`${commandEnvironment[name]} must name an absolute executable and safe arguments`);
  }
  return { command: configured[0], args: [...configured.slice(1), ...args] };
}

function spawnCommand(name, args, options = {}) {
  const invocation = commandInvocation(name, args);
  const result = spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  });
  if (Object.hasOwn(commandEnvironment, name)) {
    // Native tools can echo credentials or service-file lines on failure.
    // Keep exit/signal failure behavior, never forward their raw diagnostics.
    if (result.error) result.error = new Error(`Native backup ${name} could not complete`);
    result.stderr = result.status === 0 ? '' : `Native backup ${name} failed`;
  }
  return result;
}

function run(name, args, options = {}) {
  const result = spawnCommand(name, args, options);

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    const stderr = redactSensitiveText(result.stderr?.trim() ?? '');
    throw new Error(`${formatCommandForError(name, args)} failed${stderr ? `: ${stderr}` : ''}`);
  }

  return result;
}

function commandVersion(name) {
  try {
    const result = spawnCommand(name, ['--version']);
    if (result.error || result.status !== 0) {
      return undefined;
    }
    return (result.stdout.trim() || result.stderr.trim()) || undefined;
  } catch {
    return undefined;
  }
}

function formatCommandForError(name, args) {
  return [name, ...args.map((arg) => redactSensitiveText(arg))].join(' ');
}

function redactSensitiveText(value) {
  return String(value)
    .replace(/\b(postgres(?:ql)?:\/\/)([^:\s/@]+):([^@\s]+)@/gi, '$1<redacted>@')
    .replace(/\b(rediss?:\/\/)([^:\s/@]+:)?([^@\s]+)@/gi, '$1<redacted>@')
    .replace(/([?&](?:password|pass|token|secret|authkey|key)=)[^&\s]+/gi, '$1<redacted>');
}

function copyIfPresent(sourcePath, targetRoot, copiedPaths, backupRoot) {
  const absoluteSource = resolve(sourcePath);

  assertPathCanBeIncluded(absoluteSource, backupRoot);

  if (!existsSync(absoluteSource)) {
    return;
  }

  const targetPath = join(targetRoot, archivePathForIncludedPath(absoluteSource));
  mkdirSync(dirname(targetPath), { recursive: true });
  cpSync(absoluteSource, targetPath, {
    recursive: true,
    dereference: false,
    errorOnExist: false,
    force: true,
    preserveTimestamps: true,
    verbatimSymlinks: true
  });
  synchronizeCopiedEntryModes(absoluteSource, targetPath);
  copiedPaths.push({
    sourcePath,
    archivePath: toArchivePath(relative(targetRoot, targetPath))
  });
}

function synchronizeCopiedEntryModes(sourcePath, targetPath) {
  const source = lstatSync(sourcePath);
  const target = lstatSync(targetPath);
  if (source.isSymbolicLink()) {
    if (!target.isSymbolicLink() || readlinkSync(sourcePath) !== readlinkSync(targetPath)) {
      throw new Error(`Backup symbolic-link copy changed its target: ${sourcePath}`);
    }
    return;
  }
  if (source.isDirectory()) {
    if (!target.isDirectory()) {
      throw new Error(`Backup directory copy changed entry type: ${sourcePath}`);
    }
    const sourceNames = readdirSync(sourcePath).sort();
    const targetNames = readdirSync(targetPath).sort();
    if (JSON.stringify(sourceNames) !== JSON.stringify(targetNames)) {
      throw new Error(`Backup directory copy changed its entry set: ${sourcePath}`);
    }
    for (const entryName of sourceNames) {
      synchronizeCopiedEntryModes(join(sourcePath, entryName), join(targetPath, entryName));
    }
    chmodSync(targetPath, captureBackupEntryMode(source, `Backup source directory ${sourcePath}`));
    return;
  }
  if (source.isFile()) {
    if (!target.isFile() || source.nlink !== 1 || target.nlink !== 1) {
      throw new Error(`Backup regular-file copy is unsafe: ${sourcePath}`);
    }
    chmodSync(targetPath, captureBackupEntryMode(source, `Backup source file ${sourcePath}`));
    return;
  }
  throw new Error(`Backup source contains an unsupported filesystem entry: ${sourcePath}`);
}

function assertPathCanBeIncluded(sourcePath, backupRoot) {
  const relativeToBackupRoot = relative(resolve(backupRoot), sourcePath);
  if (relativeToBackupRoot === '' || (!relativeToBackupRoot.startsWith('..') && !relativeToBackupRoot.startsWith(sep))) {
    throw new Error(`BACKUP_INCLUDE_PATHS must not include BACKUP_DIR or a path inside it: ${sourcePath}`);
  }
  const resolvedSource = resolve(sourcePath);
  const forbiddenRoot = FORBIDDEN_FILESYSTEM_INCLUDE_ROOTS.find((root) => {
    const relativeToRoot = relative(root, resolvedSource);
    return relativeToRoot === '' || (!relativeToRoot.startsWith('..') && !relativeToRoot.startsWith(sep));
  });
  if (forbiddenRoot) {
    throw new Error(
      `BACKUP_INCLUDE_PATHS must not include non-authoritative, retired, or separately snapshotted state under ${forbiddenRoot}: ${sourcePath}`
    );
  }
}

function archivePathForIncludedPath(absoluteSource) {
  const normalized = absoluteSource.replace(/^[A-Za-z]:/, '').replace(/^[/\\]+/, '');
  return join('paths', normalized);
}

function postgresDumpTargets() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for PostgreSQL backups');
  }

  const targets = [{
    id: 'platform',
    source: 'DATABASE_URL',
    databaseUrl,
    optional: false
  }];

  const whatsmeowDatabaseUrl = whatsmeowStoreDsn(databaseUrl, process.env.WA_WHATSMEOW_STORE_DSN || '');
  if (
    whatsmeowDatabaseUrl &&
    !isSamePostgresDumpTarget(databaseUrl, whatsmeowDatabaseUrl) &&
    !postgresDumpCoversAllSchemas(databaseUrl, whatsmeowDatabaseUrl)
  ) {
    targets.push({
      id: 'whatsmeow',
      source: process.env.WA_WHATSMEOW_STORE_DSN ? 'WA_WHATSMEOW_STORE_DSN' : 'DATABASE_URL schema=whatsmeow',
      databaseUrl: whatsmeowDatabaseUrl,
      optional: true
    });
  }

  return targets;
}

function createPostgresDumps(targetRoot, stagingDir, includeWhatsmeowPostgres) {
  const dumps = [];
  const extensionCapturedDatabases = new Set();
  mkdirSync(targetRoot, { recursive: true });

  for (const target of postgresDumpTargets().filter((dumpTarget) => includeWhatsmeowPostgres || dumpTarget.id !== 'whatsmeow')) {
    const parsed = parsePostgresUrl(target.databaseUrl);
    if (target.optional && parsed.schema && !postgresSchemaExists(target.databaseUrl, parsed.schema)) {
      dumps.push({
        id: target.id,
        source: target.source,
        included: false,
        reason: `schema ${parsed.schema} not present`,
        schema: parsed.schema
      });
      continue;
    }

    const dumpPath = join(targetRoot, `${target.id}.pgdump`);
    const capturesDatabaseExtensions = !extensionCapturedDatabases.has(parsed.databaseKey);
    const extensions = capturesDatabaseExtensions
      ? postgresInstalledExtensions(target.databaseUrl)
      : [];
    withPostgresCredentials(target.databaseUrl, (connection, env) => {
      run('pg_dump', pgDumpArgs(connection, dumpPath, extensions, parsed.schema), { env });
    });
    assertFileCreated(dumpPath, 'PostgreSQL dump');
    extensionCapturedDatabases.add(parsed.databaseKey);
    dumps.push({
      id: target.id,
      source: target.source,
      included: true,
      archivePath: toArchivePath(relative(stagingDir, dumpPath)),
      schema: parsed.schema,
      extensions,
      format: 'pg_dump custom',
      pgDumpVersion: commandVersion('pg_dump')
    });
  }

  return dumps;
}

function pgDumpArgs(connection, targetPath, extensions, schema) {
  const args = ['--format=custom', '--compress=9', '--no-owner', '--no-privileges', `--file=${targetPath}`];
  if (schema) {
    args.push(`--schema=${schema}`);
    for (const extension of extensions) {
      args.push(`--extension=${extension}`);
    }
  }
  args.push(connection);
  return args;
}

function postgresInstalledExtensions(databaseUrl) {
  const result = withPostgresCredentials(databaseUrl, (connection, env) => spawnCommand('psql', [
    '--no-psqlrc',
    '--tuples-only',
    '--no-align',
    '--set=ON_ERROR_STOP=1',
    '--command',
    `SELECT extname
       FROM pg_catalog.pg_extension
      WHERE extname <> 'plpgsql'
      ORDER BY extname`,
    connection
  ], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }));

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const stderr = redactSensitiveText(result.stderr?.trim() ?? '');
    throw new Error(`Unable to enumerate installed PostgreSQL extensions${stderr ? `: ${stderr}` : ''}`);
  }
  return normalizePostgresExtensionNames(
    result.stdout.split('\n').map((entry) => entry.trim()).filter(Boolean),
    'Installed PostgreSQL extensions'
  );
}

function postgresSchemaExists(databaseUrl, schema) {
  const result = withPostgresCredentials(databaseUrl, (connection, env) => spawnCommand('psql', [
    '--no-psqlrc',
    '--tuples-only',
    '--no-align',
    '--set=ON_ERROR_STOP=1',
    '--command',
    `SELECT 1 FROM information_schema.schemata WHERE schema_name = ${postgresStringLiteral(schema)}`,
    connection
  ], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }));

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const stderr = redactSensitiveText(result.stderr?.trim() ?? '');
    throw new Error(`Unable to check PostgreSQL schema${stderr ? `: ${stderr}` : ''}`);
  }
  return result.stdout.trim() === '1';
}

function parsePostgresUrl(databaseUrl) {
  try {
    const parsed = new URL(databaseUrl);
    const schema = parsed.searchParams.get('schema') || undefined;
    if (schema) {
      parsed.searchParams.delete('schema');
    }
    return {
      schema,
      connectionUrl: parsed.toString(),
      databaseKey: postgresDatabaseKey(parsed)
    };
  } catch {
    return {
      schema: undefined,
      connectionUrl: databaseUrl,
      databaseKey: databaseUrl
    };
  }
}

function postgresDatabaseKey(parsed) {
  const comparable = new URL(parsed.toString());
  comparable.username = '';
  comparable.password = '';
  const params = [...comparable.searchParams.entries()].sort(([left], [right]) => left.localeCompare(right));
  comparable.search = '';
  for (const [key, value] of params) {
    comparable.searchParams.append(key, value);
  }
  return comparable.toString();
}

function isSamePostgresDumpTarget(leftUrl, rightUrl) {
  const left = parsePostgresUrl(leftUrl);
  const right = parsePostgresUrl(rightUrl);
  return left.databaseKey === right.databaseKey && (left.schema || '') === (right.schema || '');
}

function postgresDumpCoversAllSchemas(platformUrl, candidateUrl) {
  const platform = parsePostgresUrl(platformUrl);
  const candidate = parsePostgresUrl(candidateUrl);
  return platform.databaseKey === candidate.databaseKey && !platform.schema;
}

function whatsmeowStoreDsn(databaseUrl, configuredStoreDsn) {
  const configured = configuredStoreDsn.trim();
  if (configured) {
    return configured;
  }
  try {
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      return databaseUrl;
    }
    parsed.searchParams.set('schema', 'whatsmeow');
    return parsed.toString();
  } catch {
    return databaseUrl;
  }
}

function postgresStringLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function createRedisDump(targetPath, stagingDir) {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new Error('REDIS_URL is required for Redis backups');
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  const authentication = redisAuthentication(redisUrl);
  run('redis-cli', [...authentication.args, '--rdb', targetPath], { env: authentication.env });
  assertFileCreated(targetPath, 'Redis dump');
  return {
    included: true,
    archivePath: toArchivePath(relative(stagingDir, targetPath)),
    format: 'redis rdb',
    redisCliVersion: commandVersion('redis-cli')
  };
}

function createPluginSqliteBackups(sourceRoot, targetRoot, stagingDir) {
  const absoluteSourceRoot = resolve(sourceRoot);
  if (!existsSync(absoluteSourceRoot)) {
    return {
      included: true,
      sourceRoot,
      databases: []
    };
  }

  mkdirSync(targetRoot, { recursive: true });
  const databases = [];
  for (const sourcePath of listFiles(absoluteSourceRoot).filter(isSqliteDatabasePath).sort()) {
    const relativeSource = relative(absoluteSourceRoot, sourcePath);
    const targetPath = join(targetRoot, relativeSource);
    mkdirSync(dirname(targetPath), { recursive: true });
    backupSqliteDatabase(sourcePath, targetPath);
    assertFileCreated(targetPath, 'Plugin SQLite backup');
    databases.push({
      sourcePath,
      archivePath: toArchivePath(relative(stagingDir, targetPath)),
      consistency: 'sqlite vacuum into'
    });
  }

  return {
    included: true,
    sourceRoot,
    databases
  };
}

function listFiles(root) {
  const entries = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      entries.push(...listFiles(path));
      continue;
    }
    if (entry.isFile()) {
      entries.push(path);
    }
  }
  return entries;
}

function isSqliteDatabasePath(filePath) {
  return filePath.endsWith('.sqlite') && !filePath.endsWith('.sqlite-wal') && !filePath.endsWith('.sqlite-shm');
}

function backupSqliteDatabase(sourcePath, targetPath) {
  const DatabaseSync = loadDatabaseSync();
  const database = new DatabaseSync(sourcePath);
  try {
    database.exec('PRAGMA busy_timeout = 10000;');
    database.exec(`VACUUM INTO ${sqliteStringLiteral(targetPath)};`);
  } finally {
    database.close();
  }
}

function loadDatabaseSync() {
  const moduleValue = require('node:sqlite');
  if (!moduleValue.DatabaseSync) {
    throw new Error("Plugin SQLite backups require Node's node:sqlite DatabaseSync API.");
  }
  return moduleValue.DatabaseSync;
}

function sqliteStringLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function assertFileCreated(filePath, label) {
  if (!existsSync(filePath) || statSync(filePath).size === 0) {
    throw new Error(`${label} was not created or is empty: ${filePath}`);
  }
}

function createArchive(sourceDir, archivePath) {
  mkdirSync(dirname(archivePath), { recursive: true });
  run('tar', ['-czf', archivePath, '-C', dirname(sourceDir), basename(sourceDir)]);
}

function pruneBackups(backupRoot, keepCount) {
  if (keepCount === 0 || !existsSync(backupRoot)) {
    return [];
  }

  const archives = readdirSync(backupRoot)
    .filter((entry) => entry.startsWith('backup-') && entry.endsWith('.tar.gz'))
    .map((entry) => {
      const path = join(backupRoot, entry);
      return { path, mtimeMs: statSync(path).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const removed = archives.slice(keepCount);
  for (const archive of removed) {
    rmSync(archive.path);
    rmSync(`${archive.path}.sha256`, { force: true });
  }

  return removed.map((archive) => archive.path);
}

async function collectFileManifest(root) {
  const files = [];
  await collectFileManifestEntries(root, root, files);
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

async function collectFileManifestEntries(root, current, files) {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    const archivePath = toArchivePath(relative(root, path));
    if (archivePath === 'manifest.json') {
      continue;
    }
    if (entry.isDirectory()) {
      const stat = lstatSync(path);
      files.push({
        path: archivePath,
        type: 'directory',
        mode: captureBackupEntryMode(stat, `Backup directory ${archivePath}`)
      });
      await collectFileManifestEntries(root, path, files);
      continue;
    }

    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      files.push({
        path: archivePath,
        type: 'symlink',
        target: readlinkSync(path)
      });
      continue;
    }
    if (!stat.isFile()) {
      throw new Error(`Backup contains an unsupported filesystem entry: ${archivePath}`);
    }
    if (stat.nlink !== 1) {
      throw new Error(`Backup file must have exactly one link: ${archivePath}`);
    }

    files.push({
      path: archivePath,
      type: 'file',
      sizeBytes: stat.size,
      mode: captureBackupEntryMode(stat, `Backup file ${archivePath}`),
      sha256: await sha256File(path)
    });
  }
}

function sha256File(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function toArchivePath(path) {
  return path.split(sep).join('/');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const backupRoot = resolve(process.env.BACKUP_DIR || DEFAULT_BACKUP_DIR);
  const retentionCount = integerEnv('BACKUP_RETENTION_COUNT', DEFAULT_RETENTION_COUNT);
  const includePaths = splitList(process.env.BACKUP_INCLUDE_PATHS || DEFAULT_INCLUDE_PATHS);
  const includePostgres = args.includePostgres && booleanEnv('BACKUP_INCLUDE_POSTGRES', true);
  const includeWhatsmeowPostgres =
    includePostgres &&
    args.includeWhatsmeowPostgres &&
    booleanEnv('BACKUP_INCLUDE_WHATSMEOW_POSTGRES', true);
  const includeRedis = args.includeRedis && booleanEnv('BACKUP_INCLUDE_REDIS', true);
  const includePluginSqlite = args.includePluginSqlite && booleanEnv('BACKUP_INCLUDE_PLUGIN_SQLITE', true);
  const includeFilesystemPaths = args.includePaths && booleanEnv('BACKUP_INCLUDE_FILESYSTEM_PATHS', true);
  const pluginDatabaseDir = process.env.PLUGIN_DATABASE_DIR || DEFAULT_PLUGIN_DATABASE_DIR;

  if (includeFilesystemPaths) {
    for (const includePath of includePaths) {
      assertPathCanBeIncluded(resolve(includePath), backupRoot);
    }
  }

  mkdirSync(backupRoot, { recursive: true });

  const backupId = `backup-${timestamp()}`;
  const stagingWorkDir = join(backupRoot, `${backupId}.staging`);
  const stagingDir = join(stagingWorkDir, backupId);
  const archivePath = join(backupRoot, `${backupId}.tar.gz`);
  const checksumPath = `${archivePath}.sha256`;
  const copiedPaths = [];

  mkdirSync(stagingDir, { recursive: true });

  try {
    const databases = {
      postgres: {
        included: includePostgres,
        dumps: includePostgres
          ? createPostgresDumps(join(stagingDir, 'databases', 'postgres'), stagingDir, includeWhatsmeowPostgres)
          : []
      },
      redis: includeRedis
        ? createRedisDump(join(stagingDir, 'databases', 'redis', 'dump.rdb'), stagingDir)
        : { included: false },
      pluginSqlite: includePluginSqlite
        ? createPluginSqliteBackups(pluginDatabaseDir, join(stagingDir, 'databases', 'plugin-sqlite'), stagingDir)
        : { included: false, sourceRoot: pluginDatabaseDir, databases: [] }
    };

    if (includeFilesystemPaths) {
      for (const includePath of includePaths) {
        copyIfPresent(includePath, stagingDir, copiedPaths, backupRoot);
      }
    }

    const files = await collectFileManifest(stagingDir);
    writeFileSync(
      join(stagingDir, 'manifest.json'),
      `${JSON.stringify(
        {
          backupVersion: 3,
          backupId,
          createdAt: new Date().toISOString(),
          reason: args.reason,
          envFile: envContext.envFile,
          composeProjectName: process.env.COMPOSE_PROJECT_NAME || null,
          sharedVolumePrefix: process.env.WABP_SHARED_VOLUME_PREFIX || null,
          nodeVersion: process.version,
          databases,
          filesystemPaths: {
            included: includeFilesystemPaths,
            copiedPaths
          },
          files
        },
        null,
        2
      )}\n`
    );

    createArchive(stagingDir, archivePath);
    chmodSync(archivePath, 0o600);
  } finally {
    rmSync(stagingWorkDir, { recursive: true, force: true });
  }

  const archiveSha256 = await sha256File(archivePath);
  writeFileSync(checksumPath, `${archiveSha256}  ${basename(archivePath)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });
  chmodSync(checksumPath, 0o600);

  const pruned = pruneBackups(backupRoot, retentionCount);
  writeFileSync(
    1,
    `${JSON.stringify(
      {
        archivePath,
        archiveSha256,
        checksumPath,
        pruned
      },
      null,
      2
    )}\n`
  );
}

main().catch((error) => {
  writeFileSync(2, `${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
