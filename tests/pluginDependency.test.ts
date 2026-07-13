import { afterEach, describe, expect, it } from 'vitest';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { cleanupDir, createPluginDb, createPluginPackage, makeTempDir } from './pluginLifecycleTestUtils';

const tempDirs: string[] = [];

describe('plugin dependencies', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      cleanupDir(dir);
    }
  });

  it('installs required dependencies first from the registry', async () => {
    const fixture = dependencyFixture();
    const manager = fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ]);

    await manager.install('vendor.app');

    expect(fixture.store.pluginInstallations.map((row) => row.pluginId)).toEqual(['vendor.dep', 'vendor.app']);
  });

  it('fails on missing dependencies, version mismatch, and cycles', async () => {
    const fixture = dependencyFixture();
    await expect(fixture.manager([
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ]).install('vendor.app')).rejects.toThrow('missing dependency');

    await expect(fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir, [], '1.0.0'),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^2.0.0', optional: false }])
    ]).install('vendor.app')).rejects.toThrow('requires vendor.dep@^2.0.0');

    await expect(fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir, [{ pluginId: 'vendor.app', versionRange: '^1.0.0', optional: false }]),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ]).install('vendor.app')).rejects.toThrow('cycle');
  });

  it('blocks enable when a required dependency is disabled in the same scope', async () => {
    const fixture = dependencyFixture();
    const manager = fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ]);
    await manager.install('vendor.app');

    await expect(manager.setEnabled('vendor.app', 'scope-1', true)).rejects.toThrow('must be enabled in the effective scope');
    await manager.setEnabled('vendor.dep', 'scope-1', true);
    await expect(manager.setEnabled('vendor.app', 'scope-1', true)).resolves.toBeUndefined();
  });

  it('blocks removing required dependencies unless force disables dependents', async () => {
    const fixture = dependencyFixture();
    const manager = fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ]);
    await manager.install('vendor.app');
    fixture.store.pluginInstances.push(
      { pluginId: 'vendor.dep', scopeId: 'scope-1', enabled: true, configJson: {} },
      { pluginId: 'vendor.app', scopeId: 'scope-1', enabled: true, configJson: {} }
    );

    await expect(manager.remove('vendor.dep')).resolves.toMatchObject({
      kind: 'enabled',
      enabledScopes: ['scope-1']
    });
    await expect(manager.remove('vendor.dep', { force: true })).resolves.toMatchObject({
      kind: 'removed',
      disabledPlugins: ['vendor.dep', 'vendor.app']
    });
    expect(fixture.store.pluginInstances.every((row) => row.enabled === false)).toBe(true);
  });
});

function dependencyFixture() {
  const installDir = tempDir();
  const depDir = tempDir();
  const appDir = tempDir();
  const store = createPluginDb();
  createPluginPackage(depDir, { pluginId: 'vendor.dep', version: '1.0.0' });
  createPluginPackage(appDir, { pluginId: 'vendor.app', version: '1.0.0', dependencies: [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }] });
  return {
    installDir,
    depDir,
    appDir,
    store,
    manager: (plugins: any[]) => new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowLocalDev: true,
      registryIndexes: [{
        schemaVersion: 1,
        registryName: 'test',
        generatedAt: '2026-06-11T00:00:00.000Z',
        plugins
      }]
    })
  };
}

function registryPlugin(pluginId: string, sourceDir: string, dependencies: any[] = [], version = '1.0.0') {
  return {
    pluginId,
    name: pluginId,
    description: `${pluginId} description`,
    trust: 'local-dev',
    versions: [{
      version,
      coreApiRange: '>=0.1.0',
      source: { kind: 'directory', uri: sourceDir },
      cancellation: { workflows: [] },
      dependencies
    }]
  };
}

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}
