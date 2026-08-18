import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

const SPECIAL_PERMISSION_BITS = 0o7000;
const POSIX_PERMISSION_BITS = 0o777;

export function captureBackupEntryMode(metadata, label = 'Backup entry') {
  if (!metadata || typeof metadata.mode !== 'number') {
    throw new Error(`${label} has no readable POSIX mode.`);
  }
  if ((metadata.mode & SPECIAL_PERMISSION_BITS) !== 0) {
    throw new Error(`${label} uses unsupported special permission bits.`);
  }
  return metadata.mode & POSIX_PERMISSION_BITS;
}

export function normalizeBackupEntryMode(value, label = 'Backup entry mode') {
  if (!Number.isInteger(value) || value < 0 || value > POSIX_PERMISSION_BITS) {
    throw new Error(`${label} must be an integer between 0 and 0777.`);
  }
  return value;
}

export async function applyVerifiedBackupEntryModes(root, entries) {
  const modeEntries = entries
    .filter((entry) => entry.type === 'file' || entry.type === 'directory')
    .map((entry) => ({
      ...entry,
      mode: normalizeBackupEntryMode(entry.mode, `Backup entry mode for ${entry.path}`)
    }));

  const files = modeEntries
    .filter((entry) => entry.type === 'file')
    .sort((left, right) => left.path.localeCompare(right.path));
  const directories = modeEntries
    .filter((entry) => entry.type === 'directory')
    .sort((left, right) => pathDepth(right.path) - pathDepth(left.path) || right.path.localeCompare(left.path));

  for (const entry of [...files, ...directories]) {
    await applyEntryMode(root, entry);
  }
}

async function applyEntryMode(root, entry) {
  const entryPath = path.join(root, ...entry.path.split('/'));
  const expectedDirectory = entry.type === 'directory';
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (expectedDirectory ? constants.O_DIRECTORY : 0);
  const beforePath = await lstat(entryPath);
  const handle = await open(entryPath, flags);
  try {
    const beforeHandle = await handle.stat();
    assertSameEntry(beforePath, beforeHandle, entry.path);
    assertExpectedType(beforeHandle, expectedDirectory, entry.path);
    if (!expectedDirectory && beforeHandle.nlink !== 1) {
      throw new Error(`Backup file must have exactly one link before mode restoration: ${entry.path}`);
    }

    await handle.chmod(entry.mode);

    const afterHandle = await handle.stat();
    const afterPath = await lstat(entryPath);
    assertSameEntry(beforeHandle, afterHandle, entry.path);
    assertSameEntry(afterHandle, afterPath, entry.path);
    assertExpectedType(afterHandle, expectedDirectory, entry.path);
    if (captureBackupEntryMode(afterHandle, `Restored backup entry ${entry.path}`) !== entry.mode) {
      throw new Error(`Backup entry mode restoration failed: ${entry.path}`);
    }
  } finally {
    await handle.close();
  }
}

function assertSameEntry(left, right, label) {
  if (left.dev !== right.dev || left.ino !== right.ino) {
    throw new Error(`Backup entry changed during mode restoration: ${label}`);
  }
}

function assertExpectedType(metadata, expectedDirectory, label) {
  if (expectedDirectory ? !metadata.isDirectory() : !metadata.isFile()) {
    throw new Error(`Backup entry type changed during mode restoration: ${label}`);
  }
}

function pathDepth(value) {
  return value.split('/').length;
}
