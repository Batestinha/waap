import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, renameSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginPackageSourceService } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { cleanupDir, createArchiveFromDirectory, createPluginPackage, makeTempDir } from './pluginLifecycleTestUtils';

const dirs: string[] = [];
const temp = () => { const dir = makeTempDir(); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0).reverse()) cleanupDir(dir); });

async function fixture() {
  const source = temp(), installDir = temp(), artifacts = temp();
  createPluginPackage(source, { pluginId: 'vendor.integrity', version: '1.0.0' });
  const archive = createArchiveFromDirectory(source, path.join(artifacts, 'plugin.tgz'));
  const checksumSha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  const policy = { allowLocalDev: false, allowUnverifiedLoad: false };
  const prepared = await new PluginPackageSourceService({ installDir, policy, requireChecksum: true })
    .prepare({ source: { kind: 'archive', uri: archive, checksumSha256 } });
  const installation = { pluginId: prepared.packageManifest.pluginId, version: prepared.packageManifest.version,
    status: 'INSTALLED' as const, installedPath: prepared.packageDir, trustLevel: prepared.trustLevel,
    sourceKind: prepared.sourceKind, checksumSha256,
    packageManifestJson: JSON.parse(JSON.stringify(prepared.packageManifest)) };
  return { installation, policy, loader: new PluginRuntimeLoader({ policy }), marker: path.join(artifacts, 'must-not-execute') };
}

describe('installed package verification before runtime import', () => {
  it('loads an intact checksum-verified archive and rechecks it even after its module was cached', async () => {
    const { installation, loader } = await fixture();
    const record = await loader.loadInstallation(installation);
    expect(record?.plugin.manifest.pluginId).toBe('vendor.integrity');
    // The package's name rides along: a packaged plugin may declare it only in wa-plugin.json.
    expect(record?.packageName).toBe(installation.packageManifestJson.name);
    writeFileSync(path.join(installation.installedPath, 'extra.txt'), 'changed bytes');
    await expect(loader.loadInstallation(installation)).rejects.toThrow('artifact content changed');
  });

  it('rejects modified entrypoint code before any top-level side effect', async () => {
    const { installation, loader, marker } = await fixture();
    writeFileSync(path.join(installation.installedPath, 'dist/index.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); throw new Error('modified code ran');`);
    await expect(loader.loadInstallation(installation)).rejects.toThrow('artifact content changed');
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects a partial graph when a staged worker cannot verify an installed package', async () => {
    const { installation, policy } = await fixture();
    writeFileSync(path.join(installation.installedPath, 'extra.txt'), 'changed bytes');
    const db = { pluginInstallation: { findMany: async () => [installation] } } as never;
    const candidate = new PluginRuntimeLoader({ db, policy, failOnLoadError: true });
    await expect(candidate.loadPlugins()).rejects.toThrow('Failed to validate plugin vendor.integrity');
    const original = await new PluginRuntimeLoader({ db, policy }).loadPlugins();
    expect(original.skipped[0]?.pluginId).toBe('vendor.integrity');
  });

  it('rejects altered package metadata and installation identities', async () => {
    const { installation, loader } = await fixture();
    await expect(loader.loadInstallation({ ...installation, packageManifestJson: { ...installation.packageManifestJson, name: 'Changed controls owner' } }))
      .rejects.toThrow('package metadata changed');
    await expect(loader.loadInstallation({ ...installation, version: '2.0.0' })).rejects.toThrow('SDK build evidence missing or inconsistent');
    await expect(loader.loadInstallation({ ...installation, packageManifestJson: { ...installation.packageManifestJson, version: '2.0.0' } }))
      .rejects.toThrow('identity differs');
    await expect(loader.loadInstallation({ ...installation, checksumSha256: '1'.repeat(64) })).rejects.toThrow('artifact identity');
  });

  it('loads without any publisher key or stored signature and still requires an artifact checksum', async () => {
    const { installation, loader } = await fixture();
    expect((await loader.loadInstallation(installation))?.plugin.manifest.pluginId).toBe('vendor.integrity');
    await expect(loader.loadInstallation({ ...installation, checksumSha256: null })).rejects.toThrow('no recorded checksum');
  });

  it('rejects an artifact directory replaced with a link to identical content', async () => {
    const { installation, loader } = await fixture();
    const outside = path.join(temp(), 'moved-package');
    renameSync(installation.installedPath, outside);
    symlinkSync(outside, installation.installedPath, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(loader.loadInstallation(installation)).rejects.toThrow('symbolic link');
  });
});
