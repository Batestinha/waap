import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AppConfig } from '../config/runtimeConfig';

const CHROMIUM_PROFILE_LOCK_FILES = [
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'DevToolsActivePort'
] as const;

/**
 * A launch that has just failed on the profile lock leaves its zygote helpers running for a moment. They carry
 * --user-data-dir on their command line, so the cleanup waits this long for them to exit before it calls the
 * profile active (11-30: Chromium 156 refused a stale lock and the immediate scan found the failed launch's own
 * helpers, so the lock was never cleared).
 */
export const CHROMIUM_PROFILE_HELPER_SETTLE_MS = 5_000;
const CHROMIUM_PROFILE_SCAN_INTERVAL_MS = 200;

export interface ChromiumProfileLockCleanupOptions {
  settleMs?: number | undefined;
  scanIntervalMs?: number | undefined;
}

export interface ChromiumProfileLockCleanupResult {
  profileDir: string;
  removedFiles: string[];
  activeProcessPids: number[];
  skippedReason?: 'active-profile-process' | 'process-scan-unavailable' | undefined;
}

export function localAuthSessionDir(config: Pick<AppConfig, 'WA_LOCAL_AUTH_PATH' | 'WHATSAPP_SESSION_ID'>): string {
  return join(config.WA_LOCAL_AUTH_PATH, `session-${config.WHATSAPP_SESSION_ID}`);
}

export function isChromiumProfileLockError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes('profile appears to be in use') ||
    message.includes('user data directory is already in use') ||
    (message.includes('chromium has locked the profile') && message.includes('profile'));
}

export async function cleanupStaleChromiumProfileLocks(
  config: Pick<AppConfig, 'WA_LOCAL_AUTH_PATH' | 'WHATSAPP_SESSION_ID'>,
  options: ChromiumProfileLockCleanupOptions = {}
): Promise<ChromiumProfileLockCleanupResult> {
  const profileDir = localAuthSessionDir(config);
  const deadline = Date.now() + (options.settleMs ?? CHROMIUM_PROFILE_HELPER_SETTLE_MS);
  const scanIntervalMs = options.scanIntervalMs ?? CHROMIUM_PROFILE_SCAN_INTERVAL_MS;
  let activeProcessPids = await findProcessesUsingProfile(profileDir);
  while (activeProcessPids && activeProcessPids.length > 0 && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, scanIntervalMs));
    activeProcessPids = await findProcessesUsingProfile(profileDir);
  }
  if (!activeProcessPids) {
    return {
      profileDir,
      removedFiles: [],
      activeProcessPids: [],
      skippedReason: 'process-scan-unavailable'
    };
  }
  if (activeProcessPids.length > 0) {
    return {
      profileDir,
      removedFiles: [],
      activeProcessPids,
      skippedReason: 'active-profile-process'
    };
  }

  const removedFiles: string[] = [];
  for (const fileName of CHROMIUM_PROFILE_LOCK_FILES) {
    const filePath = join(profileDir, fileName);
    if (!(await pathExists(filePath))) {
      continue;
    }
    await rm(filePath, { force: true });
    removedFiles.push(fileName);
  }

  return {
    profileDir,
    removedFiles,
    activeProcessPids: []
  };
}

async function findProcessesUsingProfile(profileDir: string): Promise<number[] | undefined> {
  let entries;
  try {
    entries = await readdir('/proc', { withFileTypes: true });
  } catch {
    return undefined;
  }

  const expectedProfileDir = resolve(profileDir);
  const pids: number[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) {
      continue;
    }
    const pid = Number(entry.name);
    if (pid === process.pid) {
      continue;
    }
    const args = await readProcessArgs(pid);
    if (args.length === 0) {
      continue;
    }
    if (processArgsUseProfile(args, expectedProfileDir)) {
      pids.push(pid);
    }
  }
  return pids.sort((left, right) => left - right);
}

async function readProcessArgs(pid: number): Promise<string[]> {
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    return raw.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function processArgsUseProfile(args: string[], expectedProfileDir: string): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--user-data-dir') {
      const nextArg = args[index + 1];
      if (nextArg && resolve(nextArg) === expectedProfileDir) {
        return true;
      }
      continue;
    }
    const prefix = '--user-data-dir=';
    if (arg.startsWith(prefix) && resolve(arg.slice(prefix.length)) === expectedProfileDir) {
      return true;
    }
  }
  return false;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
