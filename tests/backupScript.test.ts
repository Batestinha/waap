import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..');
const backupScript = path.join(repoRoot, 'scripts', 'backup.mjs');

describe('backup script', () => {
  it('passes Prisma schema URLs to pg_dump as --schema plus a URL without schema query', async () => {
    const fixture = await createFixture();
    const databaseUrl = 'postgresql://backup_user:backup-pass@localhost:5432/backup_db?schema=public';

    const result = runBackup(fixture, databaseUrl);

    expect(result.status).toBe(0);
    const args = JSON.parse(await readFile(fixture.argsPath, 'utf8')) as string[];
    expect(args).toEqual([
      '--format=plain',
      '--no-owner',
      '--no-privileges',
      '--schema=public',
      '--extension=pg_trgm',
      'postgresql://backup_user:backup-pass@localhost:5432/backup_db'
    ]);
  });

  it('redacts database passwords and token-like query params in failure messages', async () => {
    const fixture = await createFixture();
    const databaseUrl =
      'postgresql://backup_user:super-secret@localhost:5432/backup_db?schema=public&token=top-secret';

    const result = runBackup(fixture, databaseUrl, {
      BACKUP_FAKE_EXIT: '1',
      BACKUP_FAKE_STDERR: `failed for ${databaseUrl}`
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('postgresql://<redacted>@localhost:5432/backup_db');
    expect(result.stderr).toContain('token=<redacted>');
    expect(result.stderr).not.toContain('super-secret');
    expect(result.stderr).not.toContain('top-secret');
  });

  it('falls back without crashing when DATABASE_URL is malformed', async () => {
    const fixture = await createFixture();
    const malformedUrl = 'not a postgres url';

    const result = runBackup(fixture, malformedUrl);

    expect(result.status).toBe(0);
    const args = JSON.parse(await readFile(fixture.argsPath, 'utf8')) as string[];
    expect(args).toEqual([
      '--format=plain',
      '--no-owner',
      '--no-privileges',
      malformedUrl
    ]);
  });
});

async function createFixture(): Promise<{ root: string; binDir: string; argsPath: string; mediaDir: string }> {
  const root = await rmSafe(path.join(os.tmpdir(), `backup-script-${Date.now()}-${Math.random().toString(16).slice(2)}`));
  const binDir = path.join(root, 'bin');
  const mediaDir = path.join(root, 'media-storage');
  const argsPath = path.join(root, 'pg-dump-args.json');
  await mkdir(binDir, { recursive: true });
  await mkdir(mediaDir, { recursive: true });
  const pgDumpPath = path.join(binDir, 'pg_dump');
  await writeFile(pgDumpPath, fakePgDumpScript(), 'utf8');
  await chmod(pgDumpPath, 0o755);
  return { root, binDir, argsPath, mediaDir };
}

function runBackup(
  fixture: { root: string; binDir: string; argsPath: string; mediaDir: string },
  databaseUrl: string,
  extraEnv: Record<string, string> = {}
) {
  return spawnSync(process.execPath, [backupScript, '--reason=test'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      BOT_ENV_FILE: path.join(fixture.root, 'missing.env'),
      DATABASE_URL: databaseUrl,
      BACKUP_DIR: path.join(fixture.root, 'backups'),
      BACKUP_INCLUDE_PATHS: fixture.mediaDir,
      BACKUP_RETENTION_COUNT: '10',
      BACKUP_FAKE_ARGS_PATH: fixture.argsPath,
      PATH: `${fixture.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      ...extraEnv
    }
  });
}

function fakePgDumpScript(): string {
  return `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
writeFileSync(process.env.BACKUP_FAKE_ARGS_PATH, JSON.stringify(process.argv.slice(2)));
if (process.env.BACKUP_FAKE_STDERR) {
  process.stderr.write(process.env.BACKUP_FAKE_STDERR);
}
if (process.env.BACKUP_FAKE_EXIT) {
  process.exit(Number(process.env.BACKUP_FAKE_EXIT));
}
process.stdout.write('-- fake database dump\\n');
`;
}

async function rmSafe(target: string): Promise<string> {
  await rm(target, { recursive: true, force: true });
  return target;
}
