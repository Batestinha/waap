import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PluginManager,
  type PluginRuntimeActivationRequest
} from '../src/platform/pluginRuntime/manager/pluginManager';
import { PluginPackageSourceService } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { createPluginDatabaseRegistry } from '../src/platform/pluginRuntime/runtime/pluginDatabase';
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
      allowSideload: true,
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

  it('requests durable runtime activation after each successful structural lifecycle change', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.activation', version: '1.0.0' });
    const store = createPluginDb();
    const requests: PluginRuntimeActivationRequest[] = [];
    const requestRuntimeActivation = vi.fn(async (input: PluginRuntimeActivationRequest) => {
      requests.push(input);
      return {
        desiredRevision: requests.length,
        activateAfter: new Date('2026-08-06T12:00:05.000Z'),
        revisionChanged: true,
        coalesced: false
      };
    });
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true,
      requestRuntimeActivation
    });

    await expect(manager.installSource('directory', sourceDir)).resolves.toMatchObject({
      runtimeActivation: { desiredRevision: 1 }
    });
    await expect(manager.verify('vendor.activation')).resolves.toMatchObject({
      runtimeActivation: { desiredRevision: 2 }
    });
    await expect(manager.trust('vendor.activation', 'VERIFIED')).resolves.toMatchObject({
      runtimeActivation: { desiredRevision: 3 }
    });
    await expect(manager.reload()).resolves.toMatchObject({
      pluginIds: ['vendor.activation'],
      runtimeActivation: { desiredRevision: 4 }
    });
    await expect(manager.remove('vendor.activation')).resolves.toMatchObject({
      kind: 'removed',
      runtimeActivation: { desiredRevision: 5 }
    });

    expect(requests).toEqual([
      { reason: 'plugin.install-source', pluginIds: ['vendor.activation'] },
      { reason: 'plugin.verify', pluginIds: ['vendor.activation'] },
      { reason: 'plugin.trust', pluginIds: ['vendor.activation'] },
      { reason: 'plugin.reload', pluginIds: ['vendor.activation'], force: true },
      { reason: 'plugin.remove', pluginIds: ['vendor.activation'] }
    ]);
  });

  it('requires package operator-console metadata to match trusted runtime config defaults', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, {
      pluginId: 'vendor.configured',
      version: '1.0.0',
      runtimeConfigDefaults: { enabled: false },
      operatorConsole: {
        configPaths: ['enabled'],
        controls: [{
          path: 'enabled',
          label: 'Enabled',
          description: 'Enable configured behavior.',
          order: 10,
          schema: { type: 'boolean' },
          ui: { widget: 'toggle', helpText: 'Enable configured behavior.' }
        }],
        internalConfigPaths: []
      }
    });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });

    await expect(manager.installSource('directory', sourceDir)).resolves.toMatchObject({
      pluginId: 'vendor.configured',
      version: '1.0.0'
    });
  });

  it('runs declared plugin database migrations during install', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const databaseDir = tempDir();
    const declarations = [{
      name: 'catalog',
      engine: 'sqlite' as const,
      scope: 'account' as const,
      migrations: 'migrations/catalog'
    }];
    createPluginPackage(sourceDir, {
      pluginId: 'vendor.catalog',
      version: '1.0.0',
      databases: declarations
    });
    mkdirSync(path.join(sourceDir, 'migrations', 'catalog'), { recursive: true });
    writeFileSync(
      path.join(sourceDir, 'migrations', 'catalog', '001_init.sql'),
      [
        'CREATE TABLE crags (id TEXT PRIMARY KEY, name TEXT NOT NULL);',
        "INSERT INTO crags (id, name) VALUES ('crag-1', 'Test Crag');"
      ].join('\n')
    );
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      pluginDatabaseDir: databaseDir,
      whatsAppAccountId: 'profile-1',
      allowSideload: true,
      allowLocalDev: true
    });

    await expect(manager.installSource('directory', sourceDir)).resolves.toMatchObject({
      pluginId: 'vendor.catalog',
      version: '1.0.0'
    });

    const registry = createPluginDatabaseRegistry({
      rootDir: databaseDir,
      whatsAppAccountId: 'profile-1',
      pluginId: 'vendor.catalog',
      declarations
    });
    try {
      expect(registry.open('catalog').get('SELECT name FROM crags WHERE id = ?', 'crag-1')).toEqual({ name: 'Test Crag' });
      expect(registry.open('catalog').get('SELECT name FROM _plugin_database_migrations WHERE name = ?', '001_init.sql'))
        .toEqual({ name: '001_init.sql' });
    } finally {
      registry.closeAll();
    }

    const beforePurge = await manager.pluginDatabaseSummaries('vendor.catalog');
    expect(beforePurge).toHaveLength(1);
    expect(beforePurge[0]?.exists).toBe(true);
    expect(beforePurge[0]?.totalBytes).toBeGreaterThan(0);

    await expect(manager.remove('vendor.catalog', { purgeData: true })).resolves.toMatchObject({
      kind: 'removed',
      purgedDatabaseFiles: expect.any(Number),
      purgedDatabaseBytes: expect.any(Number)
    });
    expect(existsSync(beforePurge[0]!.path)).toBe(false);
  });

  it('rejects trusted runtime plugins when operator-console metadata omits config paths', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, {
      pluginId: 'vendor.missing-console-metadata',
      version: '1.0.0',
      runtimeConfigDefaults: { enabled: false }
    });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });

    await expect(manager.installSource('directory', sourceDir))
      .rejects.toThrow('operator-console metadata does not match runtime config schema');
    expect(store.pluginInstallations).toHaveLength(0);
  });

  it('installs from an archive and rejects archive path traversal', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.archive', version: '1.0.0' });
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'plugin.tgz'));
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, { installDir, allowSideload: true });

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

  it('installs a registry HTTPS archive after checksum verification', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.remote', version: '1.0.0' });
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'remote.tgz'));
    const fetchImpl = archiveFetch(archivePath);
    const store = createPluginDb();
    const manager = registryArchiveManager({
      store,
      installDir,
      uri: 'https://plugins.example.test/vendor.remote-1.0.0.tgz',
      checksumSha256: sha256File(archivePath),
      fetchImpl
    });

    await expect(manager.install('vendor.remote')).resolves.toMatchObject({
      pluginId: 'vendor.remote',
      version: '1.0.0',
      sourceKind: 'ARCHIVE'
    });
    expect(fetchImpl).toHaveBeenCalledWith(expect.any(URL), { redirect: 'manual' });
    expect(store.pluginInstallations).toHaveLength(1);
    expect(store.pluginInstances).toHaveLength(0);
  });

  it('installs official registry directory packages as verified without local-dev policy', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'official.catalog-test', version: '1.0.0' });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      registryIndexes: [{
        schemaVersion: 1,
        registryName: 'official',
        generatedAt: '2026-06-22T00:00:00.000Z',
        plugins: [{
          pluginId: 'official.catalog-test',
          name: 'Catalog Test',
          description: 'Official catalog test plugin',
          trust: 'official',
          versions: [{
            version: '1.0.0',
            coreApiRange: '>=0.1.0',
            source: { kind: 'directory', uri: pathToFileURL(sourceDir).href },
            commands: ['/catalog-test run'],
            eventSubscriptions: [],
            requiredPermissions: [],
            requiredBotCapabilities: [],
            dangerousActions: [],
            backgroundJobs: [],
            cancellation: { workflows: [] },
            externalActions: [],
            services: [],
            dependencies: [],
            databases: []
          }]
        }]
      }]
    });

    await expect(manager.install('official.catalog-test')).resolves.toMatchObject({
      pluginId: 'official.catalog-test',
      version: '1.0.0',
      trustLevel: 'VERIFIED',
      sourceKind: 'DIRECTORY'
    });
  });

  it('rejects HTTPS archive checksum mismatch', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.remote', version: '1.0.0' });
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'remote.tgz'));
    const store = createPluginDb();
    const manager = registryArchiveManager({
      store,
      installDir,
      uri: 'https://plugins.example.test/vendor.remote-1.0.0.tgz',
      checksumSha256: '0'.repeat(64),
      fetchImpl: archiveFetch(archivePath)
    });

    await expect(manager.install('vendor.remote')).rejects.toThrow('checksum mismatch');
    expect(store.pluginInstallations).toHaveLength(0);
  });

  it('rejects HTTP registry archive URLs', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.remote', version: '1.0.0' });
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'remote.tgz'));
    const store = createPluginDb();
    const manager = registryArchiveManager({
      store,
      installDir,
      uri: 'http://plugins.example.test/vendor.remote-1.0.0.tgz',
      checksumSha256: sha256File(archivePath),
      fetchImpl: archiveFetch(archivePath)
    });

    await expect(manager.install('vendor.remote')).rejects.toThrow('HTTPS');
    expect(store.pluginInstallations).toHaveLength(0);
  });

  it('rejects oversized HTTPS archives', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.remote', version: '1.0.0' });
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'remote.tgz'));
    const store = createPluginDb();
    const manager = registryArchiveManager({
      store,
      installDir,
      uri: 'https://plugins.example.test/vendor.remote-1.0.0.tgz',
      checksumSha256: sha256File(archivePath),
      fetchImpl: archiveFetch(archivePath),
      maxPackageBytes: Math.max(1, statSync(archivePath).size - 1)
    });

    await expect(manager.install('vendor.remote')).rejects.toThrow('maximum size');
    expect(store.pluginInstallations).toHaveLength(0);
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

function registryArchiveManager(input: {
  store: ReturnType<typeof createPluginDb>;
  installDir: string;
  uri: string;
  checksumSha256: string;
  fetchImpl: typeof fetch;
  maxPackageBytes?: number | undefined;
}): PluginManager {
  return new PluginManager(input.store.db, [], { record: async () => undefined }, {
    installDir: input.installDir,
    registryIndexes: [{
      schemaVersion: 1,
      registryName: 'remote',
      generatedAt: '2026-06-12T00:00:00.000Z',
      plugins: [{
        pluginId: 'vendor.remote',
        name: 'Vendor Remote',
        description: 'Remote plugin',
        trust: 'verified',
        versions: [{
          version: '1.0.0',
          coreApiRange: '>=0.1.0',
          source: { kind: 'archive', uri: input.uri },
          checksumSha256: input.checksumSha256,
          commands: ['/remote run'],
          eventSubscriptions: [],
          requiredPermissions: [],
          requiredBotCapabilities: [],
          dangerousActions: [],
          backgroundJobs: [],
          cancellation: { workflows: [] },
          externalActions: [],
          services: [],
          dependencies: [],
          databases: []
        }]
      }]
    }],
    packageSource: new PluginPackageSourceService({
      installDir: input.installDir,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false, trustedPublicKeys: [] },
      fetchImpl: input.fetchImpl,
      maxPackageBytes: input.maxPackageBytes
    })
  });
}

function archiveFetch(archivePath: string): typeof fetch {
  return vi.fn(async (url: URL) => new Response(readFileSync(archivePath), {
    status: 200,
    statusText: 'OK',
    headers: {
      'content-length': String(statSync(archivePath).size)
    }
  })) as unknown as typeof fetch;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}
