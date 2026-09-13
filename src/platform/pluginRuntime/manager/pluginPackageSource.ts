import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { PluginSourceKind as PrismaPluginSourceKind, PluginTrustLevel } from '@prisma/client';
import type { RegistryPluginVersion } from './pluginRegistryIndex';
import {
  type PluginPackageManifest,
  readPluginPackageManifest
} from './pluginPackageManifest';
import {
  type PluginLoadPolicy,
  verifyEd25519ChecksumSignature
} from './pluginTrust';

export type PluginInstallSource =
  | { kind: 'directory'; uri: string }
  | { kind: 'archive'; uri: string }
  | { kind: 'signed_bundle'; uri: string; checksumSha256?: string | undefined; signature?: SignatureMetadata | undefined }
  | { kind: 'npm'; uri: string; packageName?: string | undefined }
  | { kind: 'git'; uri: string; ref?: string | undefined };

export interface SignatureMetadata {
  algorithm: 'ed25519';
  keyId: string;
  signature: string;
}

export interface PreparedPluginPackage {
  packageDir: string;
  packageManifest: PluginPackageManifest;
  checksumSha256: string;
  sourceKind: PrismaPluginSourceKind;
  sourceUri: string;
  packageName?: string | undefined;
  signature?: SignatureMetadata | undefined;
  signerKeyId?: string | undefined;
  trustLevel: PluginTrustLevel;
}

export interface NpmPluginResolver {
  resolve(source: Extract<PluginInstallSource, { kind: 'npm' }>, tempDir: string): Promise<string>;
}

export interface GitPluginResolver {
  resolve(source: Extract<PluginInstallSource, { kind: 'git' }>, tempDir: string): Promise<string>;
}

export type ExecFile = (
  file: string,
  args: readonly string[],
  options?: { cwd?: string | undefined }
) => Promise<{ stdout: string; stderr: string }>;

export interface PluginPackageSourceOptions {
  installDir: string;
  policy: PluginLoadPolicy;
  maxPackageBytes?: number | undefined;
  maxExpandedBytes?: number | undefined;
  /** Automated adoption/promotion must prove publisher trust independently of registry labels. */
  requireVerifiedSignature?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
  execFile?: ExecFile | undefined;
  npmResolver?: NpmPluginResolver | undefined;
  gitResolver?: GitPluginResolver | undefined;
}

export const DEFAULT_PLUGIN_MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_PLUGIN_MAX_EXPANDED_BYTES = 256 * 1024 * 1024;

/** Recheck a persisted content-addressed package before executing any of its code. */
export async function verifyImmutablePluginDirectory(input: {
  packageDir: string; pluginId: string; version: string; checksumSha256: string;
}): Promise<void> {
  const directory = path.resolve(input.packageDir);
  const versionDirectory = path.dirname(directory);
  const pluginDirectory = path.dirname(versionDirectory);
  const artifactsDirectory = path.dirname(pluginDirectory);
  const identity = /^([a-f0-9]{64})-([a-f0-9]{64})$/.exec(path.basename(directory));
  if (!identity || identity[1] !== input.checksumSha256 || path.basename(artifactsDirectory) !== '.artifacts' ||
      path.basename(pluginDirectory) !== input.pluginId || path.basename(versionDirectory) !== input.version) {
    throw new Error('Installed plugin artifact identity does not match its recorded package');
  }
  for (const target of [artifactsDirectory, pluginDirectory, versionDirectory, directory]) {
    const stat = await lstat(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Installed plugin artifact path contains a non-directory or symbolic link');
  }
  if (await hashDirectory(directory) !== identity[2]) throw new Error('Installed plugin artifact content changed');
}

const defaultExecFile: ExecFile = async (file, args, options) => {
  const execFile = promisify(execFileCallback);
  const result = await execFile(file, [...args], {
    cwd: options?.cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024
  });
  return {
    stdout: result.stdout,
    stderr: result.stderr
  };
};

export class PluginPackageSourceService {
  private readonly execFile: ExecFile;
  private readonly npmResolver: NpmPluginResolver;
  private readonly gitResolver: GitPluginResolver;
  private readonly fetchImpl: typeof fetch;
  private readonly maxPackageBytes: number;
  private readonly maxExpandedBytes: number;

  constructor(private readonly options: PluginPackageSourceOptions) {
    this.execFile = options.execFile ?? defaultExecFile;
    this.npmResolver = options.npmResolver ?? new NpmPackPluginResolver(this.execFile);
    this.gitResolver = options.gitResolver ?? new GitClonePluginResolver(this.execFile);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxPackageBytes = options.maxPackageBytes ?? DEFAULT_PLUGIN_MAX_PACKAGE_BYTES;
    this.maxExpandedBytes = options.maxExpandedBytes ?? DEFAULT_PLUGIN_MAX_EXPANDED_BYTES;
    for (const limit of [this.maxPackageBytes, this.maxExpandedBytes]) {
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Plugin package limits must be positive integers');
    }
  }

  async prepare(input: {
    source: PluginInstallSource;
    trustLevel?: PluginTrustLevel | undefined;
    registryVersion?: RegistryPluginVersion | undefined;
  }): Promise<PreparedPluginPackage> {
    if (this.options.requireVerifiedSignature && input.source.kind !== 'archive' && input.source.kind !== 'signed_bundle') {
      throw new Error('Verified release preparation requires a signed immutable archive');
    }
    await mkdir(this.options.installDir, { recursive: true });
    const tempDir = await this.makeTempDir();
    try {
      switch (input.source.kind) {
        case 'directory':
          return await this.prepareDirectory(input.source, input.trustLevel, input.registryVersion);
        case 'archive':
        case 'signed_bundle':
          return await this.prepareArchive(input.source, tempDir, input.trustLevel, input.registryVersion);
        case 'npm': {
          const archivePath = await this.npmResolver.resolve(input.source, tempDir);
          return await this.prepareArchive({
            kind: 'archive',
            uri: archivePath
          }, tempDir, input.trustLevel, input.registryVersion, input.source.packageName ?? input.source.uri, 'NPM', input.source.uri);
        }
        case 'git': {
          const directoryPath = await this.gitResolver.resolve(input.source, tempDir);
          return await this.preparePersistedDirectory({
            kind: 'directory',
            uri: directoryPath
          }, input.trustLevel, input.registryVersion, 'GIT', input.source.uri);
        }
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async checksumPath(targetPath: string): Promise<string> {
    const stat = await lstat(targetPath);
    if (stat.isDirectory()) {
      const contentSha256 = await hashDirectory(targetPath, this.maxExpandedBytes);
      const root = await realpath(this.options.installDir);
      const relative = path.relative(root, await realpath(targetPath)).split(path.sep);
      if (relative.length === 4 && relative[0] === '.artifacts') {
        const identity = /^([a-f0-9]{64})-([a-f0-9]{64})$/.exec(relative[3]!);
        if (!identity) throw new Error('Invalid installed plugin artifact identity');
        // The database retains this exact path, binding archive identity and extracted content.
        return identity[2] === contentSha256 ? identity[1]! : contentSha256;
      }
      return contentSha256;
    }
    if (stat.isFile()) {
      return hashFile(targetPath);
    }
    throw new Error(`Cannot checksum non-file path: ${targetPath}`);
  }

  private async prepareDirectory(
    source: Extract<PluginInstallSource, { kind: 'directory' }>,
    trustLevel: PluginTrustLevel | undefined,
    registryVersion: RegistryPluginVersion | undefined
  ): Promise<PreparedPluginPackage> {
    if (!this.options.policy.allowLocalDev && trustLevel !== 'VERIFIED') {
      throw new Error('Local plugin directory installs require PLUGIN_ALLOW_LOCAL_DEV=true.');
    }
    const packageDir = await realpath(localPath(source.uri));
    const packageManifest = await readPluginPackageManifest(packageDir);
    const checksumSha256 = await hashDirectory(packageDir, this.maxExpandedBytes);
    return {
      packageDir,
      packageManifest,
      checksumSha256,
      sourceKind: 'DIRECTORY',
      sourceUri: source.uri,
      trustLevel: trustLevel ?? trustFromRegistryOrSignature({
        checksumSha256,
        signature: registryVersion?.signature,
        policy: this.options.policy,
        fallback: 'LOCAL_DEV'
      }),
      ...(registryVersion?.signature ? { signature: registryVersion.signature } : {}),
      ...(registryVersion?.signature?.keyId ? { signerKeyId: registryVersion.signature.keyId } : {})
    };
  }

  private async prepareArchive(
    source: Extract<PluginInstallSource, { kind: 'archive' | 'signed_bundle' }>,
    tempDir: string,
    trustLevel: PluginTrustLevel | undefined,
    registryVersion: RegistryPluginVersion | undefined,
    packageName?: string | undefined,
    sourceKindOverride?: PrismaPluginSourceKind | undefined,
    sourceUriOverride?: string | undefined
  ): Promise<PreparedPluginPackage> {
    const archivePath = await this.resolveArchivePath(source.uri, tempDir);
    const checksumSha256 = await hashFile(archivePath);
    const sourceChecksum = source.kind === 'signed_bundle' ? source.checksumSha256 : undefined;
    const sourceSignature = source.kind === 'signed_bundle' ? source.signature : undefined;
    const expectedChecksum = sourceChecksum ?? registryVersion?.checksumSha256;
    if (expectedChecksum && expectedChecksum.toLowerCase() !== checksumSha256.toLowerCase()) {
      throw new Error(`Plugin archive checksum mismatch for ${source.uri}.`);
    }
    const signature = sourceSignature ?? registryVersion?.signature;
    const verifiedTrust = trustFromRegistryOrSignature({ checksumSha256, signature, policy: this.options.policy, fallback: 'UNSAFE' });
    if (this.options.requireVerifiedSignature && (!expectedChecksum || !signature || (verifiedTrust !== 'OFFICIAL' && verifiedTrust !== 'VERIFIED'))) {
      throw new Error('Plugin release requires a matching checksum and valid trusted publisher signature');
    }
    const extractionDir = path.join(tempDir, 'extracted');
    await mkdir(extractionDir);
    await extractSafeTarGz(archivePath, extractionDir, this.maxExpandedBytes);
    const packageRoot = await findExtractedPackageRoot(extractionDir);
    const packageManifest = await readPluginPackageManifest(packageRoot);
    const installedPackageDir = await this.installExtractedPackage(packageRoot, packageManifest, checksumSha256);
    return {
      packageDir: installedPackageDir,
      packageManifest,
      checksumSha256,
      sourceKind: sourceKindOverride ?? (source.kind === 'signed_bundle' ? 'SIGNED_BUNDLE' : 'ARCHIVE'),
      sourceUri: sourceUriOverride ?? source.uri,
      ...(packageName ? { packageName } : {}),
      ...(signature ? { signature } : {}),
      ...(signature?.keyId ? { signerKeyId: signature.keyId } : {}),
      trustLevel: this.options.requireVerifiedSignature ? verifiedTrust : trustLevel ?? verifiedTrust
    };
  }

  private async preparePersistedDirectory(
    source: Extract<PluginInstallSource, { kind: 'directory' }>,
    trustLevel: PluginTrustLevel | undefined,
    registryVersion: RegistryPluginVersion | undefined,
    sourceKind: PrismaPluginSourceKind,
    sourceUri: string
  ): Promise<PreparedPluginPackage> {
    const sourceDir = await realpath(localPath(source.uri));
    const packageManifest = await readPluginPackageManifest(sourceDir);
    // Validate the source first, copy privately, then hash the copy before publishing its path.
    const sourceSha256 = await hashDirectory(sourceDir, this.maxExpandedBytes);
    const staging = await this.makeTempDir();
    let packageDir: string;
    let checksumSha256: string;
    try {
      const copy = path.join(staging, 'package');
      await cp(sourceDir, copy, { recursive: true, dereference: false, errorOnExist: true });
      checksumSha256 = await hashDirectory(copy, this.maxExpandedBytes);
      if (checksumSha256 !== sourceSha256) throw new Error('Plugin source changed while preparing its snapshot');
      packageDir = await this.installExtractedPackage(copy, packageManifest, checksumSha256);
    } finally { await rm(staging, { recursive: true, force: true }); }
    return {
      packageDir,
      packageManifest,
      checksumSha256,
      sourceKind,
      sourceUri,
      trustLevel: trustLevel ?? trustFromRegistryOrSignature({
        checksumSha256,
        signature: registryVersion?.signature,
        policy: this.options.policy,
        fallback: 'UNSAFE'
      }),
      ...(registryVersion?.signature ? { signature: registryVersion.signature } : {}),
      ...(registryVersion?.signature?.keyId ? { signerKeyId: registryVersion.signature.keyId } : {})
    };
  }

  private async installExtractedPackage(packageRoot: string, packageManifest: PluginPackageManifest, checksumSha256: string): Promise<string> {
    const contentSha256 = await hashDirectory(packageRoot, this.maxExpandedBytes);
    const root = await realpath(this.options.installDir);
    let parent = root;
    for (const segment of ['.artifacts', packageManifest.pluginId, packageManifest.version]) {
      parent = path.join(parent, segment);
      if (!isPathInside(parent, root)) throw new Error('Install path escapes plugin install directory');
      await mkdir(parent, { recursive: true });
      const stat = await lstat(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !isPathInside(await realpath(parent), root)) {
        throw new Error('Plugin artifact parent must be a real directory inside the install root');
      }
    }
    // A candidate with the same version but different bytes receives a separate immutable path.
    // No operation here removes or replaces a previous package, even if later runtime checks fail.
    const destination = path.join(parent, `${checksumSha256}-${contentSha256}`);
    const verifyExisting = async () => {
      const stat = await lstat(destination);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await hashDirectory(destination, this.maxExpandedBytes) !== contentSha256) {
        throw new Error('Existing plugin artifact content does not match its immutable identity');
      }
    };
    try {
      await lstat(destination);
      await verifyExisting();
      return realpath(destination);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try {
      await rename(packageRoot, destination);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await verifyExisting();
    }
    return realpath(destination);
  }

  private async makeTempDir(): Promise<string> {
    const installDir = path.resolve(this.options.installDir);
    return realpath(await mkdtemp(path.join(installDir, '.tmp-plugin-')));
  }

  private async resolveArchivePath(uri: string, tempDir: string): Promise<string> {
    if (uri.startsWith('http://')) {
      throw new Error('Remote plugin archive downloads require HTTPS.');
    }
    if (uri.startsWith('https://')) {
      return downloadHttpsArchive({
        uri,
        tempDir,
        maxPackageBytes: this.maxPackageBytes,
        fetchImpl: this.fetchImpl
      });
    }
    const source = await open(localPath(uri), 'r');
    const destination = path.join(tempDir, 'local-plugin-archive.tgz');
    try {
      const stat = await source.stat();
      if (!stat.isFile() || stat.size > this.maxPackageBytes) throw new Error(`Plugin archive exceeds maximum size of ${this.maxPackageBytes} bytes or is not a regular file`);
      const bytes = Buffer.alloc(Math.min(stat.size + 1, this.maxPackageBytes + 1));
      let size = 0;
      while (size < bytes.length) {
        const read = await source.read(bytes, size, bytes.length - size, null);
        if (!read.bytesRead) break;
        size += read.bytesRead;
      }
      if (size !== stat.size) throw new Error('Plugin archive changed while preparing its snapshot');
      await writeFile(destination, bytes.subarray(0, size), { flag: 'wx' });
      return destination;
    } finally { await source.close(); }
  }
}

export class NpmPackPluginResolver implements NpmPluginResolver {
  constructor(private readonly execFile: ExecFile = defaultExecFile) {}

  async resolve(source: Extract<PluginInstallSource, { kind: 'npm' }>, tempDir: string): Promise<string> {
    const result = await this.execFile('npm', ['pack', source.uri, '--pack-destination', tempDir]);
    const tarball = result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
    if (!tarball) {
      throw new Error(`npm pack did not produce an archive for ${source.uri}.`);
    }
    return path.resolve(tempDir, path.basename(tarball));
  }
}

export class GitClonePluginResolver implements GitPluginResolver {
  constructor(private readonly execFile: ExecFile = defaultExecFile) {}

  async resolve(source: Extract<PluginInstallSource, { kind: 'git' }>, tempDir: string): Promise<string> {
    const destination = path.join(tempDir, 'repo');
    const args = ['clone', '--depth', '1'];
    if (source.ref) {
      args.push('--branch', source.ref);
    }
    args.push(source.uri, destination);
    await this.execFile('git', args);
    return destination;
  }
}

function trustFromRegistryOrSignature(input: {
  checksumSha256: string;
  signature?: SignatureMetadata | undefined;
  policy: PluginLoadPolicy;
  fallback: PluginTrustLevel;
}): PluginTrustLevel {
  if (!input.signature) {
    return input.fallback;
  }
  const verification = verifyEd25519ChecksumSignature({
    checksumSha256: input.checksumSha256,
    signatureBase64: input.signature.signature,
    keyId: input.signature.keyId,
    trustedKeys: input.policy.trustedPublicKeys
  });
  if (!verification.verified) {
    return 'UNSAFE';
  }
  return verification.official ? 'OFFICIAL' : 'VERIFIED';
}

function isSafeArchiveEntry(entry: string): boolean {
  const normalized = path.posix.normalize(entry);
  return !entry.includes('\\') && !entry.includes(':') && !entry.includes('\0') &&
    normalized !== '.' && !normalized.startsWith('../') && normalized !== '..' &&
    !path.posix.isAbsolute(normalized) && entry.split('/').every(part => part !== '..' && (part === '.' || !/[. ]$/.test(part)));
}

async function extractSafeTarGz(archivePath: string, destination: string, maxExpandedBytes: number): Promise<void> {
  const archive = gunzipSync(await readFile(archivePath), { maxOutputLength: maxExpandedBytes });
  let offset = 0;
  const seen = new Set<string>();
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (offset + 1024 > archive.length || archive.subarray(offset).some(byte => byte !== 0)) {
        throw new Error('Plugin archive has invalid end markers or trailing content');
      }
      return;
    }
    const name = tarString(header, 0, 100);
    const prefix = tarString(header, 345, 155);
    const entryName = prefix ? `${prefix}/${name}` : name;
    const typeFlag = tarString(header, 156, 1) || '0';
    const size = tarOctal(header, 124, 12);
    const expectedHeaderSum = tarOctal(header, 148, 8);
    const headerSum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (headerSum !== expectedHeaderSum) throw new Error('Plugin archive header checksum mismatch');
    if (!entryName || !isSafeArchiveEntry(entryName)) throw new Error(`Plugin archive contains unsafe path: ${entryName}`);
    if (typeFlag !== '0' && typeFlag !== '5') throw new Error('Plugin archive contains unsupported link or device entries.');
    const target = path.resolve(destination, entryName);
    if (!isPathInside(target, path.resolve(destination))) throw new Error(`Plugin archive contains unsafe path: ${entryName}`);
    const normalized = path.posix.normalize(entryName).replace(/\/$/, '');
    if (seen.has(normalized)) throw new Error('Plugin archive contains a duplicate entry');
    seen.add(normalized);
    if (seen.size > 100_000) throw new Error('Plugin archive contains too many entries');
    const dataOffset = offset + 512;
    const nextOffset = dataOffset + Math.ceil(size / 512) * 512;
    if (nextOffset > archive.length || (typeFlag === '5' && size !== 0)) throw new Error('Plugin archive contains truncated or invalid entry content');
    if (typeFlag === '5') {
      await mkdir(target, { recursive: true });
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, archive.subarray(dataOffset, dataOffset + size), { flag: 'wx' });
    }
    offset = nextOffset;
  }
  throw new Error('Plugin archive is missing complete end markers');
}

function tarOctal(header: Buffer, offset: number, length: number): number {
  const value = tarString(header, offset, length).trim();
  if (!/^[0-7]+$/.test(value)) throw new Error('Plugin archive contains an invalid numeric header');
  const parsed = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('Plugin archive contains an invalid numeric header');
  return parsed;
}

function tarString(header: Buffer, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end >= 0 ? end : raw.length).toString('utf8');
}

async function findExtractedPackageRoot(tempDir: string): Promise<string> {
  const candidates: string[] = [];
  if (await hasPackageManifest(tempDir)) candidates.push(tempDir);
  const entries = await readdir(tempDir, { withFileTypes: true });
  for (const entry of entries.filter(entry => entry.isDirectory())) {
    const candidate = path.join(tempDir, entry.name);
    if (await hasPackageManifest(candidate)) candidates.push(candidate);
  }
  if (candidates.length !== 1) throw new Error('Plugin archive must contain exactly one wa-plugin.json package at the root or one top-level directory.');
  return realpath(candidates[0]!);
}

async function hasPackageManifest(packageDir: string): Promise<boolean> {
  try {
    const stat = await lstat(path.join(packageDir, 'wa-plugin.json'));
    return stat.isFile();
  } catch {
    return false;
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', resolve);
  });
  return hash.digest('hex');
}

async function hashDirectory(directoryPath: string, maxBytes = DEFAULT_PLUGIN_MAX_EXPANDED_BYTES): Promise<string> {
  const root = await realpath(directoryPath);
  const files = await listDirectoryFiles(root);
  const hash = createHash('sha256');
  let bytes = 0;
  for (const file of files.sort()) {
    const relative = path.relative(root, file).replace(/\\/g, '/');
    hash.update(relative);
    hash.update('\0');
    const stat = await lstat(file);
    bytes += stat.size;
    if (!stat.isFile() || stat.nlink !== 1 || bytes > maxBytes) throw new Error('Plugin directory exceeds expanded size limit or contains a non-regular file');
    const content = await readFile(file);
    if (content.length !== stat.size) throw new Error('Plugin file changed while hashing its content');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function listDirectoryFiles(directoryPath: string): Promise<string[]> {
  const entries = await readdir(directoryPath, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const target = path.join(directoryPath, entry.name);
    const stat = await lstat(target);
    if (stat.isSymbolicLink()) {
      throw new Error(`Plugin package contains a symbolic link: ${target}`);
    }
    if (entry.isDirectory()) {
      files.push(...await listDirectoryFiles(target));
    } else if (entry.isFile()) {
      files.push(await realpath(target));
    } else {
      throw new Error('Plugin package contains a non-regular file');
    }
    if (files.length > 100_000) throw new Error('Plugin package contains too many files');
  }
  return files;
}

function localPath(uri: string): string {
  return uri.startsWith('file://') ? fileURLToPath(uri) : uri;
}

async function downloadHttpsArchive(input: {
  uri: string;
  tempDir: string;
  maxPackageBytes: number;
  fetchImpl: typeof fetch;
}): Promise<string> {
  let currentUrl = new URL(input.uri);
  if (currentUrl.protocol !== 'https:') {
    throw new Error('Remote plugin archive downloads require HTTPS.');
  }
  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    const response = await input.fetchImpl(currentUrl, { redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Plugin archive redirect from ${currentUrl.href} did not include a location.`);
      }
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'https:') {
        throw new Error('Plugin archive redirects must remain HTTPS.');
      }
      currentUrl = nextUrl;
      continue;
    }
    if (!response.ok) {
      throw new Error(`Plugin archive request failed for ${currentUrl.href}: ${response.status} ${response.statusText}`);
    }
    if (new URL(response.url || currentUrl.href).protocol !== 'https:') {
      throw new Error('Plugin archive redirects must remain HTTPS.');
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0);
    if (contentLength > input.maxPackageBytes) {
      throw new Error(`Plugin archive exceeds maximum size of ${input.maxPackageBytes} bytes.`);
    }
    if (!response.body) {
      throw new Error(`Plugin archive response for ${currentUrl.href} did not include a body.`);
    }
    const destination = path.join(input.tempDir, 'downloaded-plugin-archive.tgz');
    await writeResponseBodyToFile(response.body, destination, input.maxPackageBytes);
    return destination;
  }
  throw new Error(`Plugin archive download exceeded redirect limit for ${input.uri}.`);
}

async function writeResponseBodyToFile(
  body: ReadableStream<Uint8Array>,
  destination: string,
  maxPackageBytes: number
): Promise<void> {
  const file = await open(destination, 'w');
  let bytes = 0;
  let failed = false;
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxPackageBytes) {
        throw new Error(`Plugin archive exceeds maximum size of ${maxPackageBytes} bytes.`);
      }
      await file.writeFile(value);
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    await file.close();
    if (failed) await rm(destination, { force: true });
  }
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
