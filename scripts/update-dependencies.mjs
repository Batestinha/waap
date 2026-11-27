#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.some(arg => arg !== '--check')) throw Error('Usage: npm run deps:update -- [--check]');
const installed = join(homedir(), '.local/lib/wabp-transport-updates/run.py');
const source = join(repo, 'ops/transport-updates/run.py');
let command;
if (existsSync(installed) || (existsSync(join(repo, '.git')) && existsSync(source))) {
  command = ['python3', [existsSync(installed) ? installed : source, '--repo', repo, '--runtime-only', ...args]];
} else {
  // The console's existing dependency-check action runs inside a release image.
  const receipt = JSON.parse(readFileSync('/usr/local/share/wabp-runtime-inventory.json', 'utf8'));
  command = [process.execPath, [join(repo, 'ops/dependencies/runtime-verify.cjs'), '--live', receipt.manifestSha256]];
}
const result = spawnSync(command[0], command[1], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
