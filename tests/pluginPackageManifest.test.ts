import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, afterEach } from 'vitest';
import {
  assertRuntimeManifestMatchesPackage,
  isPackageCompatibleWithCore,
  pluginPackageManifestSchema,
  readPluginPackageManifest
} from '../src/core/pluginManager/pluginPackageManifest';

const tempDirs: string[] = [];

describe('plugin package manifest', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses a safe manifest without importing plugin code', async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'wa-plugin.json'), JSON.stringify(packageManifest(), null, 2));
    writeFileSync(path.join(dir, 'dist-index-marker.js'), 'throw new Error("must not be imported");');

    await expect(readPluginPackageManifest(dir)).resolves.toMatchObject({
      pluginId: 'vendor.plugin',
      version: '1.2.3',
      coreApiRange: '^0.1.0',
      entrypoint: 'dist/index.js'
    });
  });

  it('rejects invalid ids, ranges, and entrypoints', () => {
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ pluginId: 'Vendor.Plugin' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ version: 'latest' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ coreApiRange: 'next' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ entrypoint: '/tmp/plugin.js' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ entrypoint: '../plugin.js' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ entrypoint: 'dist/../../plugin.js' })))
      .toThrow();
  });

  it('reports core compatibility from the package manifest', () => {
    expect(isPackageCompatibleWithCore(packageManifest({ coreApiRange: '^0.1.0' }))).toBe(true);
    expect(isPackageCompatibleWithCore(packageManifest({ coreApiRange: '^2.0.0' }))).toBe(false);
  });

  it('verifies runtime manifest fields against safe package metadata', () => {
    const safe = packageManifest();
    const runtime = {
      pluginId: safe.pluginId,
      kind: safe.kind,
      version: safe.version,
      coreApiRange: safe.coreApiRange,
      messageNamespace: safe.messageNamespace,
      descriptionKey: safe.descriptionKey,
      defaultMessages: { [safe.descriptionKey]: safe.description },
      commands: safe.commands,
      requiredPermissions: safe.requiredPermissions,
      requiredBotCapabilities: safe.requiredBotCapabilities,
      configSchema: { parse: (value: unknown) => value },
      dangerousActions: safe.dangerousActions,
      backgroundJobs: safe.backgroundJobs,
      dependencies: safe.dependencies,
      dataVersion: safe.dataVersion
    };

    expect(() => assertRuntimeManifestMatchesPackage(runtime as never, safe)).not.toThrow();
    expect(() => assertRuntimeManifestMatchesPackage({
      ...runtime,
      commands: ['/vendor other']
    } as never, safe)).toThrow('commands');
  });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-plugin-package-'));
  tempDirs.push(dir);
  return dir;
}

function packageManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    pluginId: 'vendor.plugin',
    name: 'Vendor Plugin',
    description: 'Safe description text',
    kind: 'managed_group',
    version: '1.2.3',
    coreApiRange: '^0.1.0',
    entrypoint: 'dist/index.js',
    messageNamespace: 'vendor.plugin',
    descriptionKey: 'vendor.plugin.description',
    commands: ['/vendor run'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    dangerousActions: [],
    backgroundJobs: [],
    dependencies: [
      { pluginId: 'vendor.other', versionRange: '^1.0.0', optional: false }
    ],
    dataVersion: '1',
    ...overrides
  };
}
