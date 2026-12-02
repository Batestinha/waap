#!/usr/bin/env node
// Verifies the dependency inventory of the running release image. Selecting and releasing upstream updates is the
// maintainers' job, in their own repository; an install updates by moving to a newer WABP release.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.argv.slice(2).some(arg => arg !== '--check')) throw Error('Usage: npm run deps:update -- [--check]');
const inventory = '/usr/local/share/wabp-runtime-inventory.json';
let receipt;
try { receipt = JSON.parse(readFileSync(inventory, 'utf8')); } catch {
  throw Error('No runtime inventory at ' + inventory + '. Run this inside a WABP release image that carries one.');
}
const result = spawnSync(process.execPath, [join(repo, 'ops/dependencies/runtime-verify.cjs'), '--live', receipt.manifestSha256], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
