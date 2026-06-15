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
  fetchImpl?: typeof fetch | undefined;
  execFile?: ExecFile | undefined;
  npmResolver?: NpmPluginResolver | undefined;
  gitResolver?: GitPluginResolver | undefined;
}

export const DEFAULT_PLUGIN_MAX_PACKAGE_BYTES = 50 * 1024 * 1024;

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

  constructor(private readonly options: PluginPackageSourceOptions) {
    this.execFile = options.execFile ?? defaultExecFile;
    this.npmResolver = options.npmResolver ?? new NpmPackPluginResolver(this.execFile);
    this.gitResolver = options.gitResolver ?? new GitClonePluginResolver(this.execFile);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxPackageBytes = options.maxPackageBytes ?? DEFAULT_PLUGIN_MAX_PACKAGE_BYTES;
  }

  async prepare(input: {
    source: PluginInstallSource;
    trustLevel?: PluginTrustLevel | undefined;
    registryVersion?: RegistryPluginVersion | undefined;
  }): Promise<PreparedPluginPackage> {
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
      return hashDirectory(targetPath);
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
    const checksumSha256 = await hashDirectory(packageDir);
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
    await extractSafeTarGz(archivePath, tempDir);
    const packageRoot = await findExtractedPackageRoot(tempDir);
    const packageManifest = await readPluginPackageManifest(packageRoot);
    const installedPackageDir = await this.installExtractedPackage(packageRoot, packageManifest);
    const signature = sourceSignature ?? registryVersion?.signature;
    return {
      packageDir: installedPackageDir,
      packageManifest,
      checksumSha256,
      sourceKind: sourceKindOverride ?? (source.kind === 'signed_bundle' ? 'SIGNED_BUNDLE' : 'ARCHIVE'),
      sourceUri: sourceUriOverride ?? source.uri,
      ...(packageName ? { packageName } : {}),
      ...(signature ? { signature } : {}),
      ...(signature?.keyId ? { signerKeyId: signature.keyId } : {}),
      trustLevel: trustLevel ?? trustFromRegistryOrSignature({
        checksumSha256,
        signature,
        policy: this.options.policy,
        fallback: 'UNSAFE'
      })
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
    const destination = path.resolve(this.options.installDir, packageManifest.pluginId, packageManifest.version);
    await mkdir(path.dirname(destination), { recursive: true });
    await rm(destination, { recursive: true, force: true });
    await cp(sourceDir, destination, {
      recursive: true,
      dereference: false,
      errorOnExist: false
    });
    const packageDir = await realpath(destination);
    const checksumSha256 = await hashDirectory(packageDir);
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

  private async installExtractedPackage(packageRoot: string, packageManifest: PluginPackageManifest): Promise<string> {
    const destination = path.resolve(this.options.installDir, packageManifest.pluginId, packageManifest.version);
    if (!isPathInside(destination, path.resolve(this.options.installDir))) {
      throw new Error(`Install path escapes plugin install directory: ${destination}`);
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await rm(destination, { recursive: true, force: true });
    await rename(packageRoot, destination);
    return realpath(destination);
  }

  private async makeTempDir(): Promise<string> {
    const parent = path.resolve(this.options.installDir, '.tmp');
    await mkdir(parent, { recursive: true });
    return realpath(await mkdtemp(path.join(parent, 'plugin-')));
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
    return localPath(uri);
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
  const normalized = path.posix.normalize(entry.replace(/\\/g, '/'));
  return normalized !== '.' &&
    !normalized.startsWith('../') &&
    normalized !== '..' &&
    !normalized.includes('/../') &&
    !path.posix.isAbsolute(normalized);
}

async function extractSafeTarGz(archivePath: string, destination: string): Promise<void> {
  const archive = gunzipSync(await readFile(archivePath));
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      return;
    }
    const name = tarString(header, 0, 100);
    const prefix = tarString(header, 345, 155);
    const entryName = prefix ? `${prefix}/${name}` : name;
    const typeFlag = tarString(header, 156, 1) || '0';
    const size = parseInt(tarString(header, 124, 12).trim() || '0', 8);
    if (!entryName || !isSafeArchiveEntry(entryName)) {
      throw new Error(`Plugin archive contains unsafe path: ${entryName}`);
    }
    if (typeFlag !== '0' && typeFlag !== '5' && typeFlag !== '\0') {
      throw new Error('Plugin archive contains unsupported link or device entries.');
    }
    const target = path.resolve(destination, entryName);
    if (!isPathInside(target, path.resolve(destination))) {
      throw new Error(`Plugin archive contains unsafe path: ${entryName}`);
    }
    const dataOffset = offset + 512;
    if (typeFlag === '5') {
      await mkdir(target, { recursive: true });
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, archive.subarray(dataOffset, dataOffset + size));
    }
    offset = dataOffset + Math.ceil(size / 512) * 512;
  }
}

function tarString(header: Buffer, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end >= 0 ? end : raw.length).toString('utf8');
}

async function findExtractedPackageRoot(tempDir: string): Promise<string> {
  if (await hasPackageManifest(tempDir)) {
    return realpath(tempDir);
  }
  const entries = await readdir(tempDir, { withFileTypes: true });
  const candidates = entries.filter((entry) => entry.isDirectory());
  for (const candidate of candidates) {
    const candidatePath = path.join(tempDir, candidate.name);
    if (await hasPackageManifest(candidatePath)) {
      return realpath(candidatePath);
    }
  }
  throw new Error('Plugin archive does not contain wa-plugin.json at the root or one top-level directory.');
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

async function hashDirectory(directoryPath: string): Promise<string> {
  const root = await realpath(directoryPath);
  const files = await listDirectoryFiles(root);
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    const relative = path.relative(root, file).replace(/\\/g, '/');
    hash.update(relative);
    hash.update('\0');
    hash.update(await readFile(file));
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
    }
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
  try {
    const reader = body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxPackageBytes) {
        throw new Error(`Plugin archive exceeds maximum size of ${maxPackageBytes} bytes.`);
      }
      await file.write(Buffer.from(value));
    }
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  } finally {
    await file.close();
  }
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
