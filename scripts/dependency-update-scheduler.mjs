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
  const minutes = Number.parseInt(
    process.env.DEPENDENCY_UPDATE_INTERVAL_MINUTES || `${DEFAULT_INTERVAL_MINUTES}`,
    10
  );
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error('DEPENDENCY_UPDATE_INTERVAL_MINUTES must be a positive integer');
  }

  return minutes * 60 * 1000;
}

function runUpdate() {
  const scriptPath = resolve(currentDir, 'update-dependencies.mjs');
  const result = spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const stdout = result.stdout?.trim();
  if (stdout) {
    console.log(stdout);
  }

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    const stderr = result.stderr?.trim();
    throw new Error(stderr || `dependency update exited with status ${result.status}`);
  }
}

async function sleep(ms) {
  await new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

async function main() {
  const interval = intervalMs();
  const runImmediately = (process.env.DEPENDENCY_UPDATE_RUN_ON_START || 'true').toLowerCase() !== 'false';

  console.log(
    JSON.stringify({
      event: 'dependencyUpdateSchedulerStarted',
      intervalMinutes: interval / 60 / 1000,
      runImmediately
    })
  );

  if (runImmediately) {
    runUpdate();
  }

  for (;;) {
    await sleep(interval);
    runUpdate();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
