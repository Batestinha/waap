import { chownSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_RUNTIME_UID = 1000;
const DEFAULT_RUNTIME_GID = 1000;
const DEFAULT_RUNTIME_HOME = '/app/tmp/runtime-user-home';

export function runtimeUserChildOptions(): { uid?: number; gid?: number } {
  const ids = runtimeUserIds();
  return ids ? { uid: ids.uid, gid: ids.gid } : {};
}

export function runtimeUserChildEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const ids = runtimeUserIds();
  if (!ids) {
    return {};
  }
  const runtimeHome = runtimeUserHomePath(env);
  ensureRuntimeUserHomeWritable(runtimeHome, ids.uid, ids.gid);
  return runtimeUserHomeEnvironment(runtimeHome);
}

export function runtimeUserHomeEnvironment(runtimeHome: string): Record<string, string> {
  return {
    HOME: runtimeHome,
    XDG_CONFIG_HOME: path.join(runtimeHome, '.config'),
    XDG_CACHE_HOME: path.join(runtimeHome, '.cache'),
    PUPPETEER_CACHE_DIR: path.join(runtimeHome, '.cache', 'puppeteer')
  };
}

export function ensureLocalAuthPathWritable(localAuthPath: string, whatsAppSessionId: string): void {
  const ids = runtimeUserIds();
  if (!ids) {
    return;
  }
  const sessionDir = path.join(localAuthPath, `session-${whatsAppSessionId}`);
  mkdirSync(sessionDir, { recursive: true });
  chownExisting(localAuthPath, ids.uid, ids.gid);
  chownRecursive(sessionDir, ids.uid, ids.gid);
}

function runtimeUserIds(): { uid: number; gid: number } | null {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    return null;
  }
  return {
    uid: positiveInteger(process.env.WA_BOT_RUNTIME_UID) ?? DEFAULT_RUNTIME_UID,
    gid: positiveInteger(process.env.WA_BOT_RUNTIME_GID) ?? DEFAULT_RUNTIME_GID
  };
}

function runtimeUserHomePath(env: NodeJS.ProcessEnv): string {
  const configured = String(env.WA_BOT_RUNTIME_HOME ?? '').trim();
  return configured || DEFAULT_RUNTIME_HOME;
}

function ensureRuntimeUserHomeWritable(runtimeHome: string, uid: number, gid: number): void {
  mkdirSync(path.join(runtimeHome, '.config'), { recursive: true });
  mkdirSync(path.join(runtimeHome, '.cache', 'puppeteer'), { recursive: true });
  chownRecursive(runtimeHome, uid, gid);
}

function chownRecursive(targetPath: string, uid: number, gid: number): void {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    return;
  }
  chownSync(targetPath, uid, gid);
  if (!stat.isDirectory()) {
    return;
  }
  for (const entry of readdirSync(targetPath)) {
    chownRecursive(path.join(targetPath, entry), uid, gid);
  }
}

function chownExisting(targetPath: string, uid: number, gid: number): void {
  try {
    const stat = lstatSync(targetPath);
    if (!stat.isSymbolicLink()) {
      chownSync(targetPath, uid, gid);
    }
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function positiveInteger(value: unknown): number | null {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
