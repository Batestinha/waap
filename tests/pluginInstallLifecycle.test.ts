import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginManager } from '../src/platform/plugins/manager/pluginManager';
import { createArchiveFromDirectory, cleanupDir, createPluginDb, createPluginPackage, createTarGzArchive, makeTempDir } from './pluginLifecycleTestUtils';

const tempDirs: string[] = [];

describe('plugin install lifecycle', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      cleanupDir(dir);
    }
  });

  it('installs from a local directory into PluginInstallation and PluginDefinition without enabling PluginInstance', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.plugin', version: '1.0.0' });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowLocalDev: true
    });

    await expect(manager.installSource('directory', sourceDir)).resolves.toMatchObject({
      pluginId: 'vendor.plugin',
      version: '1.0.0',
      trustLevel: 'LOCAL_DEV',
      sourceKind: 'DIRECTORY'
    });

    expect(store.pluginInstallations).toHaveLength(1);
    expect(store.pluginDefinitions).toHaveLength(1);
    expect(store.pluginInstances).toHaveLength(0);
  });

  it('installs from an archive and rejects archive path traversal', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.archive', version: '1.0.0' });
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'plugin.tgz'));
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, { installDir });

    await expect(manager.installSource('archive', archivePath, 'VERIFIED')).resolves.toMatchObject({
      pluginId: 'vendor.archive',
      version: '1.0.0',
      trustLevel: 'VERIFIED',
      sourceKind: 'ARCHIVE'
    });

    const unsafeArchive = path.join(archiveDir, 'unsafe.tgz');
    await expect(createUnsafeArchive(archiveDir, unsafeArchive)).resolves.toBe(unsafeArchive);
    await expect(manager.installSource('archive', unsafeArchive, 'VERIFIED')).rejects.toThrow('unsafe path');
  });
});

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}

async function createUnsafeArchive(workDir: string, archivePath: string): Promise<string> {
  createTarGzArchive(archivePath, [
    { name: '../wa-plugin.json', type: 'file', content: Buffer.from('{}') }
  ]);
  return archivePath;
}
