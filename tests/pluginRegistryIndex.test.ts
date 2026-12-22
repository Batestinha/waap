import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadPluginRegistryIndex,
  registryVersions,
  selectCompatibleRegistryVersion
} from '../src/platform/pluginRuntime/manager/pluginRegistryIndex';

const tempDirs: string[] = [];

describe('plugin registry index', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads historical WAAPS metadata without enabling those builds or accepting aliases on new builds', async () => {
    const old = versionEntry({ sdkVersion: '0.3.117', eventSubscriptions: ['group.scope.covered'], externalActions: [
      { actionId: 'vendor.plugin.run', scope: 'scope', access: 'mutation' }
    ] });
    const index = await loadPluginRegistryIndex(registryFile(registryIndex({ versions: [
      old, { ...old, version: '2.0.0', sdkVersion: '0.4.0' }
    ] })));
    expect(index.plugins[0]?.versions).toMatchObject([{ eventSubscriptions: ['group.unit.covered'], externalActions: [{ binding: 'unit' }] }]);
    expect(registryVersions([index], 'vendor.plugin')[0]?.compatible).toBe(false);
  });

  it('loads a local registry index and selects the newest compatible version', async () => {
    const file = registryFile(registryIndex({
      versions: [versionEntry({ version: '2.0.0' }), versionEntry({ sdkVersion: '0.4.0' })]
    }));
    const index = await loadPluginRegistryIndex(file);

    expect(index.registryName).toBe('local');
    expect(selectCompatibleRegistryVersion([index], 'vendor.plugin')).toMatchObject({
      plugin: { pluginId: 'vendor.plugin' },
      version: { version: '1.2.3', dataVersion: '7' },
      compatible: true
    });
  });

  it('applies the people-only restriction to a declared role and rejects an unknown role', async () => {
    const roles = [{ key: 'mod', labelKey: 'role.mod', descriptionKey: 'role.mod.help', permissions: ['manage'] }];
    const valid = versionEntry({ roles, humanOnlyRoles: ['mod'] });
    const invalid = versionEntry({ version: '2.0.0', roles, humanOnlyRoles: ['missing'] });
    const skipped: Array<{ reason: string }> = [];
    const index = await loadPluginRegistryIndex(registryFile(registryIndex({ versions: [valid, invalid] })),
      { onSkipped: entry => skipped.push(entry) });
    expect(index.plugins[0]?.versions.map(version => [version.version, version.roles[0]?.humanOnly])).toEqual([['1.2.3', true]]);
    expect(skipped[0]?.reason).toContain('role declared by this plugin');
  });

  it('skips one version this host cannot read instead of failing the whole index', async () => {
    const future = versionEntry({ version: '2.0.0', roles: [{ key: 'admin', labelKey: 'a', descriptionKey: 'b',
      permissions: ['x'], fromANewerCore: true }] });
    const index = registryIndex({ versions: [versionEntry({ version: '1.2.3' }), future] });
    const other = { ...index.plugins[0], pluginId: 'vendor.other', name: 'Other' };
    const skipped: unknown[] = [];
    const loaded = await loadPluginRegistryIndex(registryFile({ ...index, plugins: [...index.plugins, other] }),
      { onSkipped: entry => skipped.push(entry) });
    expect(loaded.plugins.map(plugin => [plugin.pluginId, plugin.versions.map(version => version.version)]))
      .toEqual([['vendor.plugin', ['1.2.3']], ['vendor.other', ['1.2.3']]]);
    expect(skipped).toEqual([
      expect.objectContaining({ pluginId: 'vendor.plugin', version: '2.0.0' }),
      expect.objectContaining({ pluginId: 'vendor.other', version: '2.0.0' })
    ]);
  });

  it('leaves out a plugin with no readable version and still fails a broken index header', async () => {
    const skipped: unknown[] = [];
    const loaded = await loadPluginRegistryIndex(registryFile(registryIndex({ versions: [versionEntry({ version: 'nope' })] })),
      { onSkipped: entry => skipped.push(entry) });
    expect(loaded.plugins).toEqual([]);
    expect(skipped).toContainEqual({ pluginId: 'vendor.plugin', reason: 'no readable version' });
    await expect(loadPluginRegistryIndex(registryFile({ ...registryIndex(), schemaVersion: 2 }))).rejects.toThrow();
  });

  it('reads unsigned archives and normalizes retired signing metadata without using a publisher key', async () => {
    const legacy = versionEntry({ source: { kind: 'signed_bundle', uri: 'https://example.test/old.tgz' },
      signature: { algorithm: 'retired', keyId: 'missing-publisher', signature: 'unused' } });
    const index = await loadPluginRegistryIndex(registryFile(registryIndex({ versions: [legacy] })));
    expect(index.plugins[0]?.versions[0]?.source.kind).toBe('archive');
    expect(index.plugins[0]?.versions[0]).not.toHaveProperty('signature');
    const unsigned = await loadPluginRegistryIndex(registryFile(registryIndex()));
    expect(unsigned.plugins[0]?.versions[0]?.checksumSha256).toBe('a'.repeat(64));
  });

  it('rejects registry archives that omit their checksum', async () => {
    const version = versionEntry({ checksumSha256: undefined });
    // The version is unreadable: it is left out (with the reason), not offered for install.
    const skipped: Array<{ reason: string }> = [];
    const index = await loadPluginRegistryIndex(registryFile(registryIndex({ versions: [version] })), { onSkipped: entry => skipped.push(entry) });
    expect(index.plugins).toEqual([]);
    expect(skipped[0]?.reason).toContain('Archive packages require a SHA-256 checksum');
  });

  it('reports incompatible versions when no compatible version matches', async () => {
    const file = registryFile(registryIndex({
      versions: [
        versionEntry({ version: '2.0.0', coreApiRange: '^2.0.0' })
      ]
    }));
    const index = await loadPluginRegistryIndex(file);

    expect(selectCompatibleRegistryVersion([index], 'vendor.plugin')).toMatchObject({
      version: { version: '2.0.0' },
      compatible: false
    });
    expect(registryVersions([index], 'vendor.plugin')).toEqual([
      expect.objectContaining({ compatible: false })
    ]);
  });

  it('supports HTTP loading through an injectable fetch implementation', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify(registryIndex())
    })) as unknown as typeof fetch;

    await expect(loadPluginRegistryIndex('https://registry.example.test/index.json', { fetchImpl }))
      .resolves.toMatchObject({ registryName: 'local' });
    expect(fetchImpl).toHaveBeenCalledWith('https://registry.example.test/index.json');
  });

  it('accepts advisory operator-console metadata on registry versions', async () => {
    const file = registryFile(registryIndex({
      versions: [
        versionEntry({
          operatorConsole: {
            configPaths: ['enabled'],
            controls: [{
              path: 'enabled',
              label: 'Enabled',
              description: 'Enable the plugin.',
              order: 10,
              schema: { type: 'boolean' },
              ui: { widget: 'toggle', helpText: 'Enable the plugin.' }
            }],
            internalConfigPaths: []
          }
        })
      ]
    }));

    await expect(loadPluginRegistryIndex(file)).resolves.toMatchObject({
      plugins: [{
        versions: [{
          operatorConsole: {
            configPaths: ['enabled'],
            controls: [expect.objectContaining({ path: 'enabled' })]
          }
        }]
      }]
    });
  });

  it('accepts hierarchical help metadata and validates its command references', async () => {
    const help = {
      featureId: 'vendor-feature',
      titleKey: 'vendor.plugin.help.title',
      summaryKey: 'vendor.plugin.help.summary',
      topics: [{
        topicId: 'run',
        titleKey: 'vendor.plugin.help.run.title',
        summaryKey: 'vendor.plugin.help.run.summary',
        commands: ['/vendor run']
      }]
    };
    const valid = registryFile(registryIndex({
      versions: [versionEntry({ commands: ['/vendor run'], help })]
    }));
    const invalid = registryFile(registryIndex({
      versions: [versionEntry({ commands: [], help })]
    }));

    await expect(loadPluginRegistryIndex(valid)).resolves.toMatchObject({
      schemaVersion: 1,
      plugins: [{ versions: [{ help }] }]
    });
    const skipped: Array<{ reason: string }> = [];
    await expect(loadPluginRegistryIndex(invalid, { onSkipped: entry => skipped.push(entry) })).resolves.toMatchObject({ plugins: [] });
    expect(skipped[0]?.reason).toContain('Help topic references undeclared command /vendor run');
  });
});

function registryFile(value: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-plugin-registry-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'index.json');
  writeFileSync(file, JSON.stringify(value, null, 2));
  return file;
}

function registryIndex(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    registryName: 'local',
    generatedAt: '2026-06-11T00:00:00.000Z',
    plugins: [
      {
        pluginId: 'vendor.plugin',
        name: 'Vendor Plugin',
        description: 'Safe description text',
        author: { name: 'Author', url: 'https://example.test' },
        trust: 'local-dev',
        versions: [
          versionEntry({ version: '1.0.0', coreApiRange: '^9.0.0' }),
          versionEntry({ version: '1.2.3', coreApiRange: '>=0.1.0' })
        ],
        ...overrides
      }
    ]
  };
}

function versionEntry(overrides: Record<string, unknown> = {}) {
  return {
    version: '1.2.3',
    coreApiRange: '>=0.1.0',
    dataVersion: '7',
    source: { kind: 'archive', uri: 'file:///tmp/vendor-plugin.tgz' },
    checksumSha256: 'a'.repeat(64),
    cancellation: { workflows: [] },
    dependencies: [],
    ...overrides
  };
}
