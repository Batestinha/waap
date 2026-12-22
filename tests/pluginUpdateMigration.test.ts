import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPluginPackageManifest } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { assertLiveUpdateSafe } from '../src/platform/pluginRuntime/manager/liveUpdate';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';
import { cleanupDir, createPluginDb, createPluginPackage, makeTempDir } from './pluginLifecycleTestUtils';

const tempDirs: string[] = [];

describe('plugin update migrations', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      cleanupDir(dir);
    }
  });

  it('holds incompatible updates before migration until all worker generations have exited', async () => {
    const v1 = tempDir(), v2 = tempDir();
    const pluginId = 'vendor.migrator';
    createPluginPackage(v1, { pluginId, version: '1.0.0', dataVersion: '1' });
    createPluginPackage(v2, { pluginId, version: '2.0.0', dataVersion: '2' });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir: tempDir(), allowSideload: true, allowLocalDev: true
    });
    await manager.installSource('directory', v1);
    const worker = { processInstanceId: 'worker-first', stoppedAt: null as Date | null };
    store.pluginRuntimeDrainAcks.push({ processInstanceId: 'legacy', stoppedAt: null }, worker);
    await expect(manager.installSource('directory', v2)).rejects.toThrow('coordinated offline upgrade');
    expect(store.pluginDataMigrations).toHaveLength(1);
    expect(store.pluginInstallations.filter(row => row.status === 'INSTALLED').map(row => row.version)).toEqual(['1.0.0']);
    worker.stoppedAt = new Date();
    await manager.installSource('directory', v2);
    expect(store.pluginDataMigrations).toHaveLength(2);
  });

  it('permits a code-only change and holds modified SQL even when dataVersion stays the same', async () => {
    const before = tempDir(), after = tempDir();
    const store = createPluginDb();
    store.pluginRuntimeDrainAcks.push({ processInstanceId: 'worker-current', stoppedAt: null });
    for (const dir of [before, after]) {
      createPluginPackage(dir, { pluginId: 'vendor.sqlite', version: dir === before ? '1.0.0' : '1.0.1',
        databases: [{ name: 'cache', binding: 'account', engine: 'sqlite', migrations: 'migrations' }] });
      mkdirSync(join(dir, 'migrations'));
      writeFileSync(join(dir, 'migrations', '001_init.sql'), 'CREATE TABLE entries (id INTEGER PRIMARY KEY);');
    }
    const previous = { installedPath: before, dataVersion: null, packageManifestJson: await readPluginPackageManifest(before) };
    const next = await readPluginPackageManifest(after);
    const check = (hook = false) => assertLiveUpdateSafe(store.db, previous as never, next, after, hook);
    await expect(check()).resolves.toBeUndefined();
    await expect(check(true)).rejects.toThrow('coordinated offline upgrade');
    writeFileSync(join(after, 'migrations', '001_init.sql'), 'CREATE TABLE entries (id TEXT PRIMARY KEY);');
    await expect(check()).rejects.toThrow('coordinated offline upgrade');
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
      botProfileId: 'scope-1',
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
        botProfileId: 'scope-1',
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

  it('keeps the loaded manifest inventory immutable until the runtime is recycled', async () => {
    const installDir = tempDir();
    const v1 = tempDir();
    const v2 = tempDir();
    const added = tempDir();
    createPluginPackage(v1, { pluginId: 'vendor.snapshot', version: '1.0.0' });
    createPluginPackage(v2, { pluginId: 'vendor.snapshot', version: '2.0.0' });
    createPluginPackage(added, { pluginId: 'vendor.added', version: '1.0.0' });
    const store = createPluginDb();
    const options = {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    };
    const seedManager = new PluginManager(store.db, [], { record: async () => undefined }, options);
    await seedManager.installSource('directory', v1);
    const loadedV1 = await new PluginRuntimeLoader({
      db: store.db,
      policy: { allowLocalDev: true, allowUnverifiedLoad: false }
    }).loadPlugins();
    const activeManifests: PluginManifest[] = [loadedV1.plugins[0]!.manifest];
    const manager = new PluginManager(store.db, activeManifests, { record: async () => undefined }, options);

    await manager.installSource('directory', added);

    expect(activeManifests.map(({ pluginId, version }) => ({ pluginId, version }))).toEqual([
      { pluginId: 'vendor.snapshot', version: '1.0.0' }
    ]);
    expect(manager.listManifests().map(({ pluginId, version }) => ({ pluginId, version }))).toEqual([
      { pluginId: 'vendor.snapshot', version: '1.0.0' }
    ]);
    manager.listManifests().splice(0);
    expect(manager.listManifests().map(({ pluginId, version }) => ({ pluginId, version }))).toEqual([
      { pluginId: 'vendor.snapshot', version: '1.0.0' }
    ]);

    await manager.installSource('directory', v2);

    expect(activeManifests.map(({ pluginId, version }) => ({ pluginId, version }))).toEqual([
      { pluginId: 'vendor.snapshot', version: '1.0.0' }
    ]);
    expect(manager.listManifests().map(({ pluginId, version }) => ({ pluginId, version }))).toEqual([
      { pluginId: 'vendor.snapshot', version: '1.0.0' }
    ]);
  });
});

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}
