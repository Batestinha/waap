import { afterEach, describe, expect, it } from 'vitest';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { cleanupDir, createPluginDb, createPluginPackage, makeTempDir } from './pluginLifecycleTestUtils';

const tempDirs: string[] = [];

describe('plugin update migrations', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      cleanupDir(dir);
    }
  });

  it('preserves PluginInstance config and runs a data migration hook once', async () => {
    const installDir = tempDir();
    const v1 = tempDir();
    const v2 = tempDir();
    createPluginPackage(v1, { pluginId: 'vendor.migrator', version: '1.0.0', dataVersion: '1' });
    createPluginPackage(v2, { pluginId: 'vendor.migrator', version: '2.0.0', dataVersion: '2' });
    const store = createPluginDb();
    store.pluginInstances.push({
      pluginId: 'vendor.migrator',
      scopeId: 'scope-1',
      enabled: true,
      configJson: { apiKey: 'preserved' }
    });
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });

    await manager.installSource('directory', v1);
    await manager.installSource('directory', v2);
    await manager.installSource('directory', v2);

    expect(store.pluginInstances).toEqual([
      {
        pluginId: 'vendor.migrator',
        scopeId: 'scope-1',
        enabled: true,
        configJson: { apiKey: 'preserved' }
      }
    ]);
    expect(store.pluginDataMigrations.filter((row) => row.status === 'APPLIED')).toHaveLength(2);
    expect(store.pluginDataRecords.find((row) => row.key === 'count')?.valueJson).toBe(2);
  });

  it('preserves the previous active installation when migration fails', async () => {
    const installDir = tempDir();
    const v1 = tempDir();
    const v2 = tempDir();
    createPluginPackage(v1, { pluginId: 'vendor.fail', version: '1.0.0', dataVersion: '1' });
    createPluginPackage(v2, { pluginId: 'vendor.fail', version: '2.0.0', dataVersion: '2' });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });

    await manager.installSource('directory', v1);
    await expect(manager.installSource('directory', v2)).rejects.toThrow('migration failed');

    const active = store.pluginInstallations.filter((row) => row.status === 'INSTALLED');
    expect(active).toHaveLength(1);
    expect(active[0]?.version).toBe('1.0.0');
    expect(store.pluginDataMigrations.find((row) => row.toDataVersion === '2')?.status).toBe('FAILED');
  });
});

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}
