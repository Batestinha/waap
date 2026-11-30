import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SUPERVISOR = resolve(__dirname, '../scripts/account-runtime-supervisor.mjs');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A stand-in runtime with a helper child, like Prisma's query engine or the whatsmeow daemon. On SIGTERM it
// waits a moment, records whether its helper is still alive and how many stop signals it got, then exits.
const FAKE_RUNTIME = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
let signals = 0;
process.on('SIGTERM', () => {
  signals += 1;
  if (signals > 1) return;
  setTimeout(() => {
    let helperAlive = true;
    try { process.kill(helper.pid, 0); } catch { helperAlive = false; }
    fs.writeFileSync('result.json', JSON.stringify({ helperAlive, signals }));
    helper.kill('SIGKILL');
    process.exit(0);
  }, 400);
});
fs.writeFileSync('ready', String(process.pid));
setInterval(() => {}, 1000);
`;

async function waitFor(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

describe('account runtime supervisor', () => {
  it('lets the runtime drain with its helpers alive when the container stop signals the whole process group', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wabp-supervisor-'));
    roots.push(root);
    mkdirSync(join(root, 'dist/src/runtime/accountRuntime'), { recursive: true });
    writeFileSync(join(root, 'dist/src/runtime/accountRuntime/main.js'), FAKE_RUNTIME);
    // detached: the supervisor leads its own process group, as under dumb-init's default (setsid) mode.
    const supervisor = spawn(process.execPath, [SUPERVISOR], { cwd: root, detached: true, stdio: 'ignore' });
    const exited = new Promise<number | null>((resolveExit) => supervisor.once('exit', (code) => resolveExit(code)));
    await waitFor(join(root, 'ready'), 10_000);

    // What dumb-init does on docker stop: one SIGTERM to the supervisor's whole process group.
    process.kill(-supervisor.pid!, 'SIGTERM');

    expect(await exited).toBe(0);
    expect(JSON.parse(readFileSync(join(root, 'result.json'), 'utf8'))).toEqual({ helperAlive: true, signals: 1 });
  }, 20_000);
});
