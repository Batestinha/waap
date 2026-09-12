import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginPackageSourceService } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { cleanupDir, createArchiveFromDirectory, createPluginDb, createPluginPackage, createTarGzArchive, makeTempDir } from './pluginLifecycleTestUtils';

const dirs: string[] = [];
const temp = () => { const dir = makeTempDir(); dirs.push(dir); return dir; };
const checksum = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const policy = { allowLocalDev: true, allowUnverifiedLoad: false, trustedPublicKeys: [] };
function fixture(version = '1.0.0') {
  const source = temp();
  createPluginPackage(source, { pluginId: 'vendor.immutable', version });
  const archive = createArchiveFromDirectory(source, path.join(temp(), 'plugin.tgz'));
  return { source, archive };
}
afterEach(() => { for (const dir of dirs.splice(0).reverse()) cleanupDir(dir); });

describe('immutable plugin artifacts', () => {
  it('reuses identical concurrent preparations and binds the archive checksum to its extracted content', async () => {
    const { archive } = fixture();
    const installDir = temp();
    const service = new PluginPackageSourceService({ installDir, policy });
    const [first, second] = await Promise.all([1, 2].map(() => service.prepare({ source: { kind: 'archive', uri: archive } })));
    expect(first!.packageDir).toBe(second!.packageDir);
    expect(first!.packageDir).toContain(`${path.sep}.artifacts${path.sep}`);
    expect(await service.checksumPath(first!.packageDir)).toBe(checksum(archive));
    expect(readdirSync(installDir).filter(name => name.startsWith('.tmp-plugin-'))).toEqual([]);
    writeFileSync(path.join(first!.packageDir, 'dist/index.js'), 'modified code');
    expect(await service.checksumPath(first!.packageDir)).not.toBe(checksum(archive));
    await expect(service.prepare({ source: { kind: 'archive', uri: archive } })).rejects.toThrow('immutable identity');
    expect(readFileSync(path.join(first!.packageDir, 'dist/index.js'), 'utf8')).toBe('modified code');
  });

  it('retains active code, installation identity and settings when changed bytes reuse a published version', async () => {
    const { source, archive } = fixture();
    const store = createPluginDb();
    const instance = { id: 'keep-instance', pluginId: 'vendor.immutable', scopeId: 'keep-scope', enabled: true, configJson: { custom: 'keep' } };
    store.pluginInstances.push(instance);
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, { installDir: temp(), allowSideload: true });
    await manager.installSource('archive', archive, 'VERIFIED');
    const before = structuredClone(store.pluginInstallations);
    const current = store.pluginInstallations[0]!;
    const code = readFileSync(path.join(current.installedPath, 'dist/index.js'), 'utf8');
    writeFileSync(path.join(source, 'dist/index.js'), 'throw new Error("must not execute this candidate")');
    const changed = createArchiveFromDirectory(source, path.join(temp(), 'changed.tgz'));
    await expect(manager.installSource('archive', changed, 'VERIFIED')).rejects.toThrow('different immutable bytes');
    expect(store.pluginInstallations).toEqual(before);
    expect(readFileSync(path.join(current.installedPath, 'dist/index.js'), 'utf8')).toBe(code);
    expect(store.pluginInstances[0]).toMatchObject({ id: 'keep-instance', enabled: true, configJson: { custom: 'keep' } });
    await expect(manager.verify('vendor.immutable')).resolves.toMatchObject({ checksumSha256: checksum(archive), trustLevel: 'VERIFIED' });
    writeFileSync(path.join(current.installedPath, 'dist/index.js'), 'changed after installation');
    await expect(manager.verify('vendor.immutable')).resolves.toMatchObject({ trustLevel: 'UNSAFE' });
    expect(current.checksumSha256).toBe(checksum(archive));
    await expect(manager.verify('vendor.immutable')).resolves.toMatchObject({ trustLevel: 'UNSAFE' });
  });

  it('preserves the previous version when a new runtime fails to load', async () => {
    const installDir = temp();
    const old = fixture();
    const next = fixture('2.0.0');
    writeFileSync(path.join(next.source, 'dist/index.js'), 'throw new Error("invalid candidate runtime")');
    createArchiveFromDirectory(next.source, next.archive);
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, { installDir, allowSideload: true });
    await manager.installSource('archive', old.archive, 'VERIFIED');
    const previous = structuredClone(store.pluginInstallations);
    await expect(manager.installSource('archive', next.archive, 'VERIFIED')).rejects.toThrow('invalid candidate runtime');
    expect(store.pluginInstallations).toEqual(previous);
    expect(existsSync(path.join(previous[0]!.installedPath, 'dist/index.js'))).toBe(true);
  });

  it('does not permit registry labels or explicit trust to bypass automated signature verification', async () => {
    const { archive } = fixture();
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const sha = checksum(archive);
    const signature = { algorithm: 'ed25519' as const, keyId: 'fixture-publisher', signature: sign(null, Buffer.from(sha), privateKey).toString('base64') };
    const installDir = temp();
    const service = new PluginPackageSourceService({ installDir, requireVerifiedSignature: true, policy: { ...policy, trustedPublicKeys: [{ keyId: signature.keyId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), official: true }] } });
    await expect(service.prepare({ source: { kind: 'archive', uri: archive }, trustLevel: 'OFFICIAL' })).rejects.toThrow('valid trusted publisher signature');
    await expect(service.prepare({ source: { kind: 'signed_bundle', uri: archive, checksumSha256: sha, signature: { ...signature, keyId: 'unknown' } }, trustLevel: 'VERIFIED' })).rejects.toThrow('valid trusted publisher signature');
    expect(readdirSync(installDir)).toEqual([]);
    const valid = await service.prepare({ source: { kind: 'signed_bundle', uri: archive, checksumSha256: sha, signature } });
    expect(valid.trustLevel).toBe('OFFICIAL');
    await expect(service.prepare({ source: { kind: 'directory', uri: valid.packageDir }, trustLevel: 'OFFICIAL' })).rejects.toThrow('signed immutable archive');
  });

  it('rejects local compressed and expanded size violations without publishing an artifact', async () => {
    const { archive } = fixture();
    const installDir = temp();
    await expect(new PluginPackageSourceService({ installDir, policy, maxPackageBytes: 1 }).prepare({ source: { kind: 'archive', uri: archive } })).rejects.toThrow('maximum size');
    await expect(new PluginPackageSourceService({ installDir, policy, maxExpandedBytes: 512 }).prepare({ source: { kind: 'archive', uri: archive } })).rejects.toThrow();
    expect(readdirSync(installDir)).toEqual([]);
  });

  it('rejects duplicate entries, truncated content, header corruption and links', async () => {
    const { archive } = fixture();
    const tar = gunzipSync(readFileSync(archive));
    const bad = path.join(temp(), 'bad.tgz');
    const installDir = temp();
    const service = new PluginPackageSourceService({ installDir, policy });
    const assertRejected = async (bytes: Buffer) => { writeFileSync(bad, gzipSync(bytes)); await expect(service.prepare({ source: { kind: 'archive', uri: bad } })).rejects.toThrow(); };
    const corrupt = Buffer.from(tar); corrupt[0] = (corrupt[0]! + 1) % 255;
    await assertRejected(corrupt);
    await assertRejected(tar.subarray(0, 512));
    await assertRejected(tar.subarray(0, tar.length - 1024));
    createTarGzArchive(bad, [{ name: 'same.json', type: 'file', content: Buffer.from('{}') }, { name: 'same.json', type: 'file', content: Buffer.from('{}') }]);
    await expect(service.prepare({ source: { kind: 'archive', uri: bad } })).rejects.toThrow('duplicate');
    createTarGzArchive(bad, [{ name: 'link', type: 'symlink' }]);
    await expect(service.prepare({ source: { kind: 'archive', uri: bad } })).rejects.toThrow('link or device');
    expect(readdirSync(installDir)).toEqual([]);
  });

  it('snapshots Git inputs and rejects link-based updates without touching the prior artifact', async () => {
    const { source } = fixture();
    const installDir = temp();
    const service = new PluginPackageSourceService({ installDir, policy, gitResolver: { resolve: async () => source } });
    const first = await service.prepare({ source: { kind: 'git', uri: 'https://example.test/plugin.git', ref: 'pinned-commit' } });
    const previous = readFileSync(path.join(first.packageDir, 'dist/index.js'), 'utf8');
    writeFileSync(path.join(source, 'dist/index.js'), 'new commit contents');
    const second = await service.prepare({ source: { kind: 'git', uri: 'https://example.test/plugin.git', ref: 'next-commit' } });
    expect(first.packageDir).not.toBe(second.packageDir);
    expect(readFileSync(path.join(first.packageDir, 'dist/index.js'), 'utf8')).toBe(previous);
    expect(await service.checksumPath(second.packageDir)).toBe(second.checksumSha256);
    symlinkSync(temp(), path.join(source, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(service.prepare({ source: { kind: 'git', uri: 'https://example.test/plugin.git' } })).rejects.toThrow('symbolic link');
    expect(readFileSync(path.join(first.packageDir, 'dist/index.js'), 'utf8')).toBe(previous);
    expect(readdirSync(installDir).filter(name => name.startsWith('.tmp-plugin-'))).toEqual([]);
  });

  it('cancels oversized streaming downloads and closes the partial file before removing it', async () => {
    const installDir = temp();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(32)); }, cancel() { cancelled = true; } });
    const service = new PluginPackageSourceService({ installDir, policy, maxPackageBytes: 16, fetchImpl: async () => new Response(body) });
    await expect(service.prepare({ source: { kind: 'archive', uri: 'https://example.test/plugin.tgz' } })).rejects.toThrow('maximum size');
    expect(cancelled).toBe(true);
    expect(readdirSync(installDir)).toEqual([]);
  });

  it('refuses artifact-parent symlinks without modifying their external target', async () => {
    const { archive } = fixture();
    const installDir = temp();
    const outside = temp();
    mkdirSync(path.join(installDir, '.artifacts'));
    symlinkSync(outside, path.join(installDir, '.artifacts/vendor.immutable'), process.platform === 'win32' ? 'junction' : 'dir');
    const service = new PluginPackageSourceService({ installDir, policy });
    await expect(service.prepare({ source: { kind: 'archive', uri: archive } })).rejects.toThrow('real directory');
    expect(readdirSync(outside)).toEqual([]);
  });
});
