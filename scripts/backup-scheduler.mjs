#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSelectedEnv } from './operator-console-lib.mjs';

const DEFAULT_INTERVAL_MINUTES = 60 * 24;
const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '..');

loadSelectedEnv(repoRoot);

function intervalMs() {
  const minutes = Number.parseInt(process.env.BACKUP_INTERVAL_MINUTES || `${DEFAULT_INTERVAL_MINUTES}`, 10);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error('BACKUP_INTERVAL_MINUTES must be a positive integer');
  }

  return minutes * 60 * 1000;
}

function runBackup(reason) {
  const scriptPath = resolve(currentDir, 'backup.mjs');
  const result = spawnSync(process.execPath, [scriptPath, `--reason=${reason}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `backup exited with status ${result.status}`);
  }

  const output = result.stdout.trim();
  if (output) {
    console.log(output);
  }
}

async function sleep(ms) {
  await new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

async function main() {
  const interval = intervalMs();
  const runImmediately = (process.env.BACKUP_RUN_ON_START || 'true').toLowerCase() !== 'false';

  console.log(
    JSON.stringify({
      event: 'backupSchedulerStarted',
      intervalMinutes: interval / 60 / 1000,
      runImmediately
    })
  );

  if (runImmediately) {
    runBackup('scheduled-startup');
  }

  for (;;) {
    await sleep(interval);
    runBackup('scheduled');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
