import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupStaleChromiumProfileLocks, localAuthSessionDir } from '../src/platform/transport/chromiumProfileLock';

const children: ChildProcess[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function profileWithStaleLocks() {
  const root = mkdtempSync(join(tmpdir(), 'wabp-profile-lock-'));
  roots.push(root);
  const config = { WA_LOCAL_AUTH_PATH: root, WHATSAPP_SESSION_ID: 'wa-test-session' };
  const dir = localAuthSessionDir(config);
  mkdirSync(dir, { recursive: true });
  // What a killed container leaves behind: Chromium's lock names a host and pid that no longer exist.
  symlinkSync('42067b90d55c-110', join(dir, 'SingletonLock'));
  symlinkSync(join(root, 'gone', 'SingletonCookie'), join(dir, 'SingletonCookie'));
  writeFileSync(join(dir, 'DevToolsActivePort'), '9222\n');
  return { config, dir };
}

/** A process whose command line names the profile, like the zygote helpers of a Chromium launch that just failed. */
async function profileHelper(dir: string, lifetimeMs: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${lifetimeMs})`, '--', `--user-data-dir=${dir}`], { stdio: 'ignore' });
  children.push(child);
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  return child;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

describe('stale Chromium profile lock cleanup', () => {
  it('removes the lock files when no process uses the profile', async () => {
    const { config, dir } = profileWithStaleLocks();

    const result = await cleanupStaleChromiumProfileLocks(config, { settleMs: 0 });

    expect(result).toEqual({ profileDir: dir, removedFiles: ['SingletonLock', 'SingletonCookie', 'DevToolsActivePort'], activeProcessPids: [] });
    expect(exists(join(dir, 'SingletonLock'))).toBe(false);
  });

  it('waits for the failed launch helpers to exit, then removes the stale lock', async () => {
    const { config, dir } = profileWithStaleLocks();
    await profileHelper(dir, 400);

    const result = await cleanupStaleChromiumProfileLocks(config, { settleMs: 8_000, scanIntervalMs: 50 });

    expect(result.skippedReason).toBeUndefined();
    expect(result.activeProcessPids).toEqual([]);
    expect(result.removedFiles).toEqual(['SingletonLock', 'SingletonCookie', 'DevToolsActivePort']);
    expect(exists(join(dir, 'SingletonLock'))).toBe(false);
  });

  it('keeps the lock while a process still uses the profile after the wait', async () => {
    const { config, dir } = profileWithStaleLocks();
    const helper = await profileHelper(dir, 20_000);

    const result = await cleanupStaleChromiumProfileLocks(config, { settleMs: 300, scanIntervalMs: 50 });

    expect(result.skippedReason).toBe('active-profile-process');
    expect(result.activeProcessPids).toContain(helper.pid);
    expect(result.removedFiles).toEqual([]);
    expect(exists(join(dir, 'SingletonLock'))).toBe(true);
  });
});
