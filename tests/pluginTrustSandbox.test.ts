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

  it('imports unsafe plugin code while warning policy remains advisory', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    const marker = path.join(archiveDir, 'imported');
    createPluginPackage(sourceDir, { pluginId: 'vendor.unsafe', version: '1.0.0' });
    writeFileSync(path.join(sourceDir, 'dist', 'index.js'), unsafePluginSource(marker));
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'unsafe.tgz'));
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, { installDir, allowSideload: true });

    await manager.installSource('archive', archivePath);
    expect(existsSync(marker)).toBe(true);

    const loader = new PluginRuntimeLoader({
      db: store.db,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false, trustedPublicKeys: [] }
    });
    await expect(loader.loadPlugins()).resolves.toMatchObject({
      plugins: [expect.objectContaining({ manifest: expect.objectContaining({ pluginId: 'vendor.unsafe' }) })],
      skipped: []
    });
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

function unsafePluginSource(marker: string): string {
  return `
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');
module.exports = {
  manifest: {
    pluginId: 'vendor.unsafe',
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'vendor.unsafe',
    descriptionKey: 'vendor.unsafe.description',
    defaultMessages: { 'vendor.unsafe.description': 'vendor.unsafe description' },
    commands: ['/unsafe run'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    dependencies: [],
    configSchema: { parse(value) { return value || {}; } }
  },
  registerCommands() {}
};
`;
}
