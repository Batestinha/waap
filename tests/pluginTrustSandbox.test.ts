import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { cleanupDir, createArchiveFromDirectory, createPluginDb, createPluginPackage, makeTempDir } from './pluginLifecycleTestUtils';

const tempDirs: string[] = [];

describe('plugin trust and load policy', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      cleanupDir(dir);
    }
  });

  it('does not import unsafe plugin code by default', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    const marker = path.join(archiveDir, 'imported');
    createPluginPackage(sourceDir, { pluginId: 'vendor.unsafe', version: '1.0.0' });
    writeFileSync(path.join(sourceDir, 'dist', 'index.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes'); module.exports = {};`);
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'unsafe.tgz'));
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, { installDir, allowSideload: true });

    await manager.installSource('archive', archivePath);
    expect(existsSync(marker)).toBe(false);

    const loader = new PluginRuntimeLoader({
      db: store.db,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false, trustedPublicKeys: [] }
    });
    await expect(loader.loadPlugins()).resolves.toMatchObject({
      plugins: [],
      skipped: [{ pluginId: 'vendor.unsafe' }]
    });
    expect(existsSync(marker)).toBe(false);
  });

  it('gates local-dev loading on policy', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.dev', version: '1.0.0' });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });
    await manager.installSource('directory', sourceDir);

    await expect(new PluginRuntimeLoader({
      db: store.db,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false, trustedPublicKeys: [] }
    }).loadPlugins()).resolves.toMatchObject({ plugins: [] });

    await expect(new PluginRuntimeLoader({
      db: store.db,
      policy: { allowLocalDev: true, allowUnverifiedLoad: false, trustedPublicKeys: [] }
    }).loadPlugins()).resolves.toMatchObject({
      plugins: [expect.objectContaining({ manifest: expect.objectContaining({ pluginId: 'vendor.dev' }) })]
    });
  });

  it('verify recomputes checksum and marks changed artifacts unsafe', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.verify', version: '1.0.0' });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });
    await manager.installSource('directory', sourceDir);
    writeFileSync(path.join(sourceDir, 'extra.txt'), 'changed');

    await expect(manager.verify('vendor.verify')).resolves.toMatchObject({
      kind: 'verified',
      pluginId: 'vendor.verify',
      trustLevel: 'UNSAFE'
    });
    expect(store.pluginInstallations[0]?.trustLevel).toBe('UNSAFE');
  });
});

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}
