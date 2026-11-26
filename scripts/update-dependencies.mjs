#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSelectedEnv } from './operator-console-lib.mjs';

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '..');

loadSelectedEnv(repoRoot);

function run(name, args, options = {}) {
  const result = spawnSync(name, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  });

  if (result.error) {
    throw result.error;
  }

  return result;
}

function parseOutdated(stdout) {
  const output = stdout.trim();
  if (!output) {
    return {};
  }

  return JSON.parse(output);
}

function wantedVersion(name, info) {
  if (typeof info === 'string') {
    return info;
  }

  if (info && typeof info === 'object' && typeof info.wanted === 'string') {
    return info.wanted;
  }

  throw new Error(`Unable to read wanted version for ${name}`);
}

function runBackup() {
  const backupScript = resolve(currentDir, 'backup.mjs');
  const result = run(process.execPath, [backupScript, '--reason=dependency-update']);

  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || 'backup failed before dependency update');
  }

  const output = result.stdout.trim();
  if (output) {
    console.log(output);
  }
}

function main() {
  const outdatedResult = run('npm', ['outdated', '--json']);

  if (outdatedResult.status !== 0 && outdatedResult.status !== 1) {
    throw new Error(outdatedResult.stderr?.trim() || `npm outdated exited with status ${outdatedResult.status}`);
  }

  const outdated = parseOutdated(outdatedResult.stdout);
  const maintainedTransports = new Set(['@whiskeysockets/baileys', 'whatsapp-web.js']);
  const packageNames = Object.keys(outdated).filter(name => !maintainedTransports.has(name));

  if (packageNames.length === 0) {
    console.log('No updates for packages managed by the general npm updater.');
    return;
  }

  runBackup();

  const installTargets = packageNames.map((name) => `${name}@${wantedVersion(name, outdated[name])}`);
  const installResult = run('npm', ['install', ...installTargets], { stdio: 'inherit' });

  if (installResult.status !== 0) {
    throw new Error(`npm install exited with status ${installResult.status}`);
  }

  console.log(`Updated ${installTargets.length} dependency package(s): ${installTargets.join(', ')}`);
}

main();
