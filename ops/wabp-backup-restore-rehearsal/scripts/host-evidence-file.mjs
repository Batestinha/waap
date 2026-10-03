import { constants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { lstat, open } from 'node:fs/promises';

const DEFAULT_EVIDENCE_ROOT = '/rehearsal-output';
const MAX_UNIX_ID = 4_294_967_294;

export async function writeHostOwnedEvidenceFile(filePath, content, options = {}) {
  const boundary = await evidenceBoundary(filePath, options);
  let handle;
  try {
    handle = await open(
      boundary.filePath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    const openedBeforeWrite = await handle.stat();
    const pathBeforeWrite = await lstat(boundary.filePath);
    assertInitialFile(openedBeforeWrite, 'new open evidence file');
    assertInitialFile(pathBeforeWrite, 'new evidence path');
    assertHandoffProcessOwns(openedBeforeWrite);
    if (!sameFile(openedBeforeWrite, pathBeforeWrite)) {
      throw new Error('New rehearsal evidence path changed before ownership handoff.');
    }
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.chmod(0o600);
    await handle.chown(boundary.hostUid, boundary.hostGid);
    const opened = await handle.stat();
    assertFinalFile(opened, boundary, 'open evidence file');
    boundary.fileIdentity = fileIdentity(opened);
  } finally {
    await handle?.close();
  }
  await assertFinalPath(boundary);
}

export async function handoffExistingHostEvidenceFile(filePath, options = {}) {
  const boundary = await evidenceBoundary(filePath, options);
  const initial = await lstat(boundary.filePath);
  assertInitialFile(initial, 'existing evidence path');
  assertHandoffProcessOwns(initial);

  let handle;
  try {
    handle = await open(boundary.filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = await handle.stat();
    if (!sameFile(initial, opened)) {
      throw new Error('Rehearsal evidence changed while it was opened for handoff.');
    }
    await handle.chmod(0o600);
    await handle.chown(boundary.hostUid, boundary.hostGid);
    await handle.sync();
    const handedOff = await handle.stat();
    assertFinalFile(handedOff, boundary, 'handed-off evidence file');
    boundary.fileIdentity = fileIdentity(handedOff);
  } finally {
    await handle?.close();
  }
  await assertFinalPath(boundary);
}

async function evidenceBoundary(filePath, options) {
  const evidenceRoot = resolve(options.evidenceRoot ?? DEFAULT_EVIDENCE_ROOT);
  const resolvedFilePath = resolve(filePath);
  if (dirname(resolvedFilePath) !== evidenceRoot) {
    throw new Error('Rehearsal evidence handoff is restricted to a direct artifact-root child.');
  }
  const hostUid = unixId(options.hostUid ?? process.env.WABP_REHEARSAL_HOST_UID, 'host UID');
  const hostGid = unixId(options.hostGid ?? process.env.WABP_REHEARSAL_HOST_GID, 'host GID');
  const rootMetadata = await lstat(evidenceRoot);
  assertArtifactRoot(rootMetadata, hostUid, hostGid);
  return {
    evidenceRoot,
    filePath: resolvedFilePath,
    hostUid,
    hostGid,
    rootIdentity: fileIdentity(rootMetadata),
    fileIdentity: undefined
  };
}

function unixId(value, label) {
  const text = String(value ?? '');
  if (!/^(?:0|[1-9][0-9]*)$/u.test(text)) {
    throw new Error(`WABP rehearsal ${label} must be an unsigned decimal integer.`);
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_UNIX_ID) {
    throw new Error(`WABP rehearsal ${label} is outside the supported Unix ID range.`);
  }
  return parsed;
}

function assertArtifactRoot(metadata, hostUid, hostGid) {
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error('WABP rehearsal artifact root must be a non-symlink directory.');
  }
  if (metadata.uid !== hostUid || metadata.gid !== hostGid) {
    throw new Error('WABP rehearsal artifact-root owner does not match the validated host owner.');
  }
  if ((metadata.mode & 0o777) !== 0o700) {
    throw new Error('WABP rehearsal artifact root must remain mode 0700.');
  }
}

function assertFinalFile(metadata, boundary, label) {
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
    throw new Error(`WABP rehearsal ${label} is not one regular, non-linked file.`);
  }
  if (metadata.uid !== boundary.hostUid || metadata.gid !== boundary.hostGid) {
    throw new Error(`WABP rehearsal ${label} was not handed to the validated host owner.`);
  }
  if ((metadata.mode & 0o777) !== 0o600) {
    throw new Error(`WABP rehearsal ${label} must remain mode 0600.`);
  }
}

function assertInitialFile(metadata, label) {
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
    throw new Error(`WABP rehearsal ${label} must be one regular, non-linked file.`);
  }
}

function assertHandoffProcessOwns(metadata) {
  const processUid = process.getuid?.();
  const processGid = process.getgid?.();
  if (initialUnixId(processUid) === false || initialUnixId(processGid) === false) {
    throw new Error('Rehearsal evidence handoff requires numeric process ownership.');
  }
  if (metadata.uid !== processUid || metadata.gid !== processGid) {
    throw new Error('Existing rehearsal evidence is not owned by the handoff process.');
  }
}

function initialUnixId(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_UNIX_ID;
}

async function assertFinalPath(boundary) {
  const [rootMetadata, fileMetadata] = await Promise.all([
    lstat(boundary.evidenceRoot),
    lstat(boundary.filePath)
  ]);
  assertArtifactRoot(rootMetadata, boundary.hostUid, boundary.hostGid);
  if (!sameFile(rootMetadata, boundary.rootIdentity)) {
    throw new Error('WABP rehearsal artifact root changed during evidence handoff.');
  }
  assertFinalFile(fileMetadata, boundary, 'evidence path');
  if (!sameFile(fileMetadata, boundary.fileIdentity)) {
    throw new Error('WABP rehearsal evidence path changed during ownership handoff.');
  }
}

function fileIdentity(metadata) {
  return { dev: metadata.dev, ino: metadata.ino };
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}
