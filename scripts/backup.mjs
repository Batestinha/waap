#!/usr/bin/env node
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadSelectedEnv } from './operator-console-lib.mjs';

const DEFAULT_BACKUP_DIR = '/app/backups';
const DEFAULT_RETENTION_COUNT = 14;
const DEFAULT_INCLUDE_PATHS = '/app/data/wwebjs_auth,/app/data/media-storage,/app/data/plugin-databases';
const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '..');

loadSelectedEnv(repoRoot);

function parseArgs(argv) {
  const args = {
    reason: 'manual',
    includeDatabase: true
  };

  for (const arg of argv) {
    if (arg === '--skip-db') {
      args.includeDatabase = false;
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

function splitList(value) {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function run(name, args, options = {}) {
  const result = spawnSync(name, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    const stderr = redactSensitiveText(result.stderr?.trim() ?? '');
    throw new Error(`${formatCommandForError(name, args)} failed${stderr ? `: ${stderr}` : ''}`);
  }

  return result;
}

function formatCommandForError(name, args) {
  return [name, ...args.map((arg) => redactSensitiveText(arg))].join(' ');
}

function redactSensitiveText(value) {
  return String(value)
    .replace(/\bpostgres(?:ql)?:\/\/([^:\s/@]+):([^@\s]+)@/gi, 'postgresql://<redacted>@')
    .replace(/([?&](?:password|pass|token|secret)=)[^&\s]+/gi, '$1<redacted>');
}

function copyIfPresent(sourcePath, targetRoot, copiedPaths) {
  const absoluteSource = resolve(sourcePath);

  if (!existsSync(absoluteSource)) {
    return;
  }

  const targetPath = join(targetRoot, basename(sourcePath));
  cpSync(absoluteSource, targetPath, {
    recursive: true,
    dereference: false,
    errorOnExist: false,
    force: true,
    preserveTimestamps: true
  });
  copiedPaths.push(sourcePath);
}

function createDatabaseDump(targetPath) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for database backups');
  }

  const result = run('pg_dump', pgDumpArgs(databaseUrl));
  writeFileSync(targetPath, result.stdout);
}

function pgDumpArgs(databaseUrl) {
  const args = ['--format=plain', '--no-owner', '--no-privileges'];
  try {
    const parsed = new URL(databaseUrl);
    const schema = parsed.searchParams.get('schema');
    if (schema) {
      parsed.searchParams.delete('schema');
      args.push(`--schema=${schema}`);
      if (schema === 'public') {
        args.push('--extension=pg_trgm');
      }
    }
    args.push(parsed.toString());
  } catch {
    args.push(databaseUrl);
  }
  return args;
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
  }

  return removed.map((archive) => archive.path);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const backupRoot = resolve(process.env.BACKUP_DIR || DEFAULT_BACKUP_DIR);
  const retentionCount = integerEnv('BACKUP_RETENTION_COUNT', DEFAULT_RETENTION_COUNT);
  const includePaths = splitList(process.env.BACKUP_INCLUDE_PATHS || DEFAULT_INCLUDE_PATHS);

  mkdirSync(backupRoot, { recursive: true });

  const backupId = `backup-${timestamp()}`;
  const stagingDir = join(backupRoot, `${backupId}.staging`);
  const archivePath = join(backupRoot, `${backupId}.tar.gz`);
  const copiedPaths = [];

  mkdirSync(stagingDir, { recursive: true });

  try {
    if (args.includeDatabase) {
      createDatabaseDump(join(stagingDir, 'database.sql'));
    }

    for (const includePath of includePaths) {
      copyIfPresent(includePath, stagingDir, copiedPaths);
    }

    writeFileSync(
      join(stagingDir, 'manifest.json'),
      `${JSON.stringify(
        {
          backupId,
          createdAt: new Date().toISOString(),
          reason: args.reason,
          includeDatabase: args.includeDatabase,
          copiedPaths,
          nodeVersion: process.version
        },
        null,
        2
      )}\n`
    );

    createArchive(stagingDir, archivePath);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }

  const pruned = pruneBackups(backupRoot, retentionCount);
  console.log(
    JSON.stringify(
      {
        archivePath,
        pruned
      },
      null,
      2
    )
  );
}

main();
