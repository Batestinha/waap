import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PluginManager,
  type PluginRuntimeActivationRequester
} from '../src/platform/pluginRuntime/manager/pluginManager';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { createDurablePluginRemovalCoordinator } from '../src/platform/pluginRuntime/manager/pluginRemovalState';
import { testPluginTitle, cleanupDir, createPluginDb, createPluginPackage, makeTempDir } from './pluginLifecycleTestUtils';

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

  it('checks each required dependency before an unattended update changes its package', async () => {
    const fixture = dependencyFixture();
    const manager = fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ]);
    const check = vi.fn(async (id: string) => { if (id === 'vendor.dep') throw new Error('exempt dependency'); });
    await expect(manager.update('vendor.app', '1.0.0', undefined, check)).rejects.toThrow('exempt dependency');
    expect(check.mock.calls.map(([id]) => id)).toEqual(['vendor.app', 'vendor.dep']);
    expect(fixture.store.pluginInstallations).toHaveLength(0);
  });

  it('coalesces recursive registry installs into one activation request and labels updates', async () => {
    const fixture = dependencyFixture();
    const requestRuntimeActivation = vi.fn<PluginRuntimeActivationRequester>(async () => ({
      desiredRevision: 4,
      activateAfter: new Date('2026-08-06T12:00:05.000Z'),
      revisionChanged: true,
      coalesced: false
    }));
    const manager = fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ], requestRuntimeActivation);

    await manager.install('vendor.app');

    expect(requestRuntimeActivation).toHaveBeenCalledTimes(1);
    expect(requestRuntimeActivation).toHaveBeenLastCalledWith({
      reason: 'plugin.install',
      pluginIds: ['vendor.dep', 'vendor.app']
    });

    requestRuntimeActivation.mockClear();
    await manager.update('vendor.app');

    expect(requestRuntimeActivation).toHaveBeenCalledTimes(1);
    expect(requestRuntimeActivation).toHaveBeenLastCalledWith({
      reason: 'plugin.update',
      pluginIds: ['vendor.app']
    });
  });

  it('fails on missing dependencies, version mismatch, and cycles', async () => {
    const fixture = dependencyFixture();
    await expect(fixture.manager([
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ]).install('vendor.app')).rejects.toThrow('missing dependency');

    createPluginPackage(fixture.appDir, { pluginId: 'vendor.app', version: '1.0.0', dependencies: [{ pluginId: 'vendor.dep', versionRange: '^2.0.0' }] });
    await expect(fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir, [], '1.0.0'),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^2.0.0', optional: false }])
    ]).install('vendor.app')).rejects.toThrow('requires vendor.dep@^2.0.0');

    createPluginPackage(fixture.appDir, { pluginId: 'vendor.app', version: '1.0.0', dependencies: [{ pluginId: 'vendor.dep', versionRange: '^1.0.0' }] });
    createPluginPackage(fixture.depDir, { pluginId: 'vendor.dep', version: '1.0.0', dependencies: [{ pluginId: 'vendor.app', versionRange: '^1.0.0' }] });
    await expect(fixture.manager([
      registryPlugin('vendor.dep', fixture.depDir, [{ pluginId: 'vendor.app', versionRange: '^1.0.0', optional: false }]),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ]).install('vendor.app')).rejects.toThrow('cycle');
  });

  it('installs a plugin without installing its supported peers', async () => {
    const fixture = dependencyFixture();
    const integrations = [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', description: 'Adds calendar links to messages.' }];
    createPluginPackage(fixture.appDir, { pluginId: 'vendor.app', version: '1.0.0', integrations });
    const release = registryPlugin('vendor.app', fixture.appDir);
    const manager = fixture.manager([{ ...release, versions: release.versions.map(version => ({ ...version, integrations })) }]);

    await expect(manager.install('vendor.app')).resolves.toMatchObject({ pluginId: 'vendor.app' });
    expect(fixture.store.pluginInstallations.map(row => row.pluginId)).toEqual(['vendor.app']);
  });

  it('rejects mismatched relationship metadata before installing prerequisites', async () => {
    const fixture = dependencyFixture();
    const release = registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0' }]);
    release.versions[0]!.integrations.push({ pluginId: 'vendor.extra', versionRange: '*', description: 'Adds a feature.' });
    const manager = fixture.manager([registryPlugin('vendor.dep', fixture.depDir), release]);

    await expect(manager.install('vendor.app')).rejects.toThrow('Registry manifest integrations does not match');
    expect(fixture.store.pluginInstallations).toHaveLength(0);
  });

  it('blocks enable when a required dependency is disabled in the same scope', async () => {
    const fixture = dependencyFixture();
    const registryPlugins = [
      registryPlugin('vendor.dep', fixture.depDir),
      registryPlugin('vendor.app', fixture.appDir, [{ pluginId: 'vendor.dep', versionRange: '^1.0.0', optional: false }])
    ];
    const installer = fixture.manager(registryPlugins);
    await installer.install('vendor.app');
    const loaded = await new PluginRuntimeLoader({
      db: fixture.store.db,
      policy: { allowLocalDev: true, allowUnverifiedLoad: false }
    }).loadPlugins();
    const manager = fixture.manager(
      registryPlugins,
      undefined,
      loaded.plugins.map((plugin) => plugin.manifest)
    );

    await expect(manager.setEnabled('vendor.app', 'scope-1', true)).rejects.toThrow('Plugin vendor.app dependency vendor.dep must be enabled in the Bot Profile that covers this conversation.');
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
      { pluginId: 'vendor.dep', botProfileId: 'scope-1', enabled: true, configJson: {} },
      { pluginId: 'vendor.app', botProfileId: 'scope-1', enabled: true, configJson: {} }
    );

    await expect(manager.remove('vendor.dep')).resolves.toMatchObject({
      kind: 'enabled',
      enabledScopes: ['scope-1']
    });
    await expect(manager.remove('vendor.dep', { force: true })).resolves.toMatchObject({
      kind: 'removing',
      pluginId: 'vendor.dep'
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
    manager: (
      plugins: any[],
      requestRuntimeActivation?: PluginRuntimeActivationRequester,
      manifests: readonly PluginManifest[] = []
    ) => new PluginManager(store.db, manifests, { record: async () => undefined }, {
      installDir,
      allowLocalDev: true,
      coordinatePluginRemoval: createDurablePluginRemovalCoordinator(store.db),
      requestRuntimeActivation: requestRuntimeActivation ?? (async () => {
        const revision = Number(store.pluginRuntimeRevision?.revision ?? 0) + 1;
        store.pluginRuntimeRevision = {
          id: 'global',
          revision,
          desiredFingerprint: `dependency-fixture-${revision}`
        };
        return {
          desiredRevision: revision,
          activateAfter: new Date('2026-08-06T12:00:05.000Z'),
          revisionChanged: true,
          coalesced: false
        };
      }),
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
    name: testPluginTitle(pluginId),
    author: { name: 'Test Maintainers' },
    description: `${pluginId} description`,
    trust: 'local-dev',
    versions: [{
      version,
      sdkVersion: '0.4.0',
      coreApiRange: '>=0.1.0',
      source: { kind: 'directory', uri: sourceDir },
      cancellation: { workflows: [] },
      dependencies,
      integrations: [] as Array<{ pluginId: string; versionRange: string; description: string }>
    }]
  };
}

function tempDir(): string {
  const dir = makeTempDir();
  tempDirs.push(dir);
  return dir;
}
