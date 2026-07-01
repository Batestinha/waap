import { chownSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_RUNTIME_UID = 1000;
const DEFAULT_RUNTIME_GID = 1000;

export function runtimeUserChildOptions(): { uid?: number; gid?: number } {
  const ids = runtimeUserIds();
  return ids ? { uid: ids.uid, gid: ids.gid } : {};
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
