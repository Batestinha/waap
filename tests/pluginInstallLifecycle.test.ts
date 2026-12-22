import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  PluginManager,
  type PluginRuntimeActivationRequest
} from '../src/platform/pluginRuntime/manager/pluginManager';
import { createDurablePluginRemovalCoordinator } from '../src/platform/pluginRuntime/manager/pluginRemovalState';
import { validatePluginManifest, type PluginDatabaseManifest } from '../src/platform/pluginRuntime/manifest';
import type { BotPlugin } from '../src/platform/pluginRuntime/types';
import { PluginPackageSourceService } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import {
  createPluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import { createArchiveFromDirectory, cleanupDir, createPluginDb, createPluginPackage, createTarGzArchive, makeTempDir } from './pluginLifecycleTestUtils';

const tempDirs: string[] = [];
const POLL_HISTORY_OWNED_DATA = [{ resource: 'transport.poll-history' as const }];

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

  it('refuses to install or update a package that does not declare its own title and author', async () => {
    const legacyDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(legacyDir, { pluginId: 'vendor.legacy', version: '1.0.0', schemaVersion: 1, name: 'Legacy Plugin', author: undefined });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });

    await expect(manager.installSource('directory', legacyDir)).rejects.toThrow(
      'vendor.legacy@1.0.0 does not declare its title and author'
    );
    expect(store.pluginInstallations).toHaveLength(0);
    expect(store.pluginDefinitions).toHaveLength(0);
  });

  it('requests durable runtime activation after each successful structural lifecycle change', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.activation', version: '1.0.0' });
    const store = createPluginDb();
    const requests: PluginRuntimeActivationRequest[] = [];
    const requestRuntimeActivation = vi.fn(async (input: PluginRuntimeActivationRequest) => {
      requests.push(input);
      store.pluginRuntimeRevision = {
        id: 'global',
        revision: requests.length,
        desiredFingerprint: `fingerprint-${requests.length}`
      };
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
      coordinatePluginRemoval: createDurablePluginRemovalCoordinator(store.db),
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
      kind: 'removing',
      runtimeActivation: { desiredRevision: 5 }
    });
    await expect(manager.remove('vendor.activation')).resolves.toMatchObject({ kind: 'removed' });

    expect(requests).toEqual([
      { reason: 'plugin.install-source', pluginIds: ['vendor.activation'] },
      { reason: 'plugin.verify', pluginIds: ['vendor.activation'] },
      { reason: 'plugin.trust', pluginIds: ['vendor.activation'] },
      { reason: 'plugin.reload', pluginIds: ['vendor.activation'], force: true },
      { reason: 'plugin.remove', pluginIds: ['vendor.activation'], force: true }
    ]);
  });

  it('installs and updates owned-data plugins without contacting account-local transports', async () => {
    const versionOneDir = tempDir();
    const versionTwoDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(versionOneDir, {
      pluginId: 'vendor.owner-fence',
      version: '1.0.0',
      ownedData: POLL_HISTORY_OWNED_DATA
    });
    createPluginPackage(versionTwoDir, {
      pluginId: 'vendor.owner-fence',
      version: '2.0.0',
      ownedData: POLL_HISTORY_OWNED_DATA
    });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });

    await manager.installSource('directory', versionOneDir);
    await manager.installSource('directory', versionTwoDir);

    expect(store.pluginInstallations).toEqual([
      expect.objectContaining({ version: '1.0.0', status: 'REMOVED' }),
      expect.objectContaining({ version: '2.0.0', status: 'INSTALLED' })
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
      binding: 'account' as const,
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
    store.whatsAppAccounts.push({ id: 'profile-1' });
    seedStoppedAccountRuntime(store, 'profile-1');
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      pluginDatabaseDir: databaseDir,
      whatsAppAccountId: 'profile-1',
      allowSideload: true,
      allowLocalDev: true,
      ...removalCoordinatorOptions(store)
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
      kind: 'removing'
    });
    await expect(manager.remove('vendor.catalog', { purgeData: true })).resolves.toMatchObject({
      kind: 'removed',
      purgedDatabaseFiles: expect.any(Number),
      purgedDatabaseBytes: expect.any(Number)
    });
    expect(existsSync(beforePurge[0]!.path)).toBe(false);
  });

  it('runs trusted removal lifecycle hooks only after durable quiescence for every account', async () => {
    const packageDir = tempDir();
    const seenAccountIds: string[] = [];
    const plugin = removalLifecyclePlugin([], async (context) => {
      seenAccountIds.push(context.whatsAppAccountId);
    });
    const store = createPluginDb();
    store.whatsAppAccounts.push({ id: 'account-a' }, { id: 'account-b' });
    seedStoppedAccountRuntime(store, 'account-a');
    seedStoppedAccountRuntime(store, 'account-b');
    const manager = new PluginManager(store.db, [plugin.manifest], { record: async () => undefined }, {
      whatsAppAccountId: 'account-a',
      runtimePluginSources: [{ plugin, packageDir, lifecycleAuthority: 'platform' }],
      ...removalCoordinatorOptions(store)
    });
    await manager.syncDefinitions();

    await expect(manager.remove(plugin.manifest.pluginId)).resolves.toMatchObject({ kind: 'removing' });
    expect(seenAccountIds).toEqual([]);
    await expect(manager.remove(plugin.manifest.pluginId)).resolves.toMatchObject({ kind: 'removed' });

    expect(seenAccountIds).toEqual(['account-a', 'account-b']);
  });

  it('keeps owned-data purge pending until every snapshotted account acknowledges cleanup', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const databaseDir = tempDir();
    const declarations = removalDatabaseDeclarations();
    createPluginPackage(sourceDir, {
      pluginId: 'vendor.global-removal',
      version: '1.0.0',
      databases: declarations,
      ownedData: POLL_HISTORY_OWNED_DATA
    });
    mkdirSync(path.join(sourceDir, 'migrations', 'catalog'), { recursive: true });
    writeFileSync(
      path.join(sourceDir, 'migrations', 'catalog', '001_init.sql'),
      'CREATE TABLE global_data (id TEXT PRIMARY KEY);'
    );
    const store = createPluginDb();
    store.whatsAppAccounts.push({ id: 'account-a' }, { id: 'account-b' });
    seedStoppedAccountRuntime(store, 'account-a');
    seedStoppedAccountRuntime(store, 'account-b');
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      pluginDatabaseDir: databaseDir,
      whatsAppAccountId: 'account-a',
      allowSideload: true,
      allowLocalDev: true,
      ...removalCoordinatorOptions(store)
    });
    await manager.installSource('directory', sourceDir);
    const accountAPath = (await manager.pluginDatabaseSummaries('vendor.global-removal'))[0]!.path;
    const accountBRegistry = createPluginDatabaseRegistry({
      rootDir: databaseDir,
      whatsAppAccountId: 'account-b',
      pluginId: 'vendor.global-removal',
      declarations
    });
    const accountBDatabase = accountBRegistry.open('catalog');
    accountBDatabase.exec('CREATE TABLE IF NOT EXISTS account_b_data (id TEXT PRIMARY KEY);');
    const accountBPath = accountBDatabase.filePath;
    accountBRegistry.closeAll();

    const started = await manager.remove('vendor.global-removal', { purgeData: true });
    expect(started).toMatchObject({
      kind: 'removing',
      pendingAccounts: [
        { whatsAppAccountId: 'account-a' },
        { whatsAppAccountId: 'account-b' }
      ]
    });
    const installation = store.pluginInstallations.find((row) => row.pluginId === 'vendor.global-removal')!;
    const generation = installation.removalStateJson.generation as string;
    store.pluginRemovalAccountAcks.push(
      removalAccountAck(installation.id, 'account-a', generation),
      removalAccountAck(installation.id, 'account-b', generation)
    );
    await expect(manager.remove('vendor.global-removal', { purgeData: true })).resolves.toMatchObject({ kind: 'removed' });
    expect(existsSync(accountAPath)).toBe(false);
    expect(existsSync(accountBPath)).toBe(false);
  });

  it('retains plugin-owned provider data on non-purge removal', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.reinstallable', version: '1.0.0' });
    const store = createPluginDb();
    store.whatsAppAccounts.push({ id: 'never-started-account' });
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true,
      ...removalCoordinatorOptions(store)
    });
    await manager.installSource('directory', sourceDir);

    await expect(manager.remove('vendor.reinstallable')).resolves.toMatchObject({ kind: 'removing' });
    await expect(manager.remove('vendor.reinstallable')).resolves.toMatchObject({ kind: 'removed' });
  });

  it('snapshots every overlapping process registration even when the mutable activation shows only the newest PID', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.overlapping', version: '1.0.0' });
    const store = createPluginDb();
    const manager = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true,
      ...removalCoordinatorOptions(store)
    });
    await manager.installSource('directory', sourceDir);
    const now = new Date();
    store.pluginRuntimeActivations.push({
      consumerKey: 'standalone-worker:binding-a',
      consumerKind: 'STANDALONE_WORKER',
      runtimeBindingId: 'binding-a',
      whatsAppAccountId: null,
      processInstanceId: 'new-process',
      targetRevision: 1,
      targetFingerprint: 'current',
      loadedRevision: 1,
      loadedFingerprint: 'current',
      effectiveFingerprint: null,
      state: 'ACTIVE',
      startedAt: now,
      heartbeatAt: now,
      activatedAt: now,
      failedAt: null,
      stoppedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now
    });
    for (const processInstanceId of ['old-process', 'new-process']) {
      store.pluginRuntimeDrainAcks.push({
        id: `registration-${processInstanceId}`,
        consumerKey: 'standalone-worker:binding-a',
        consumerKind: 'STANDALONE_WORKER',
        runtimeBindingId: 'binding-a',
        whatsAppAccountId: null,
        processInstanceId,
        startedAt: now,
        heartbeatAt: now,
        drainingAt: null,
        stoppedAt: null,
        createdAt: now
      });
    }

    await expect(manager.remove('vendor.overlapping')).resolves.toMatchObject({
      kind: 'removing',
      pendingConsumers: expect.arrayContaining([
        expect.objectContaining({ expectedProcessInstanceId: 'old-process' }),
        expect.objectContaining({ expectedProcessInstanceId: 'new-process' })
      ])
    });
  });

  it('keeps replacement runtimes pending without the exact old-PID ack and supports explicit audited abandonment', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.abandonable', version: '1.0.0' });
    const store = createPluginDb();
    const now = new Date();
    store.pluginRuntimeActivations.push({
      consumerKey: 'standalone-worker:binding-a',
      consumerKind: 'STANDALONE_WORKER',
      runtimeBindingId: 'binding-a',
      whatsAppAccountId: null,
      processInstanceId: 'old-process',
      targetRevision: 1,
      targetFingerprint: 'old',
      loadedRevision: 1,
      loadedFingerprint: 'old',
      effectiveFingerprint: null,
      state: 'ACTIVE',
      startedAt: now,
      heartbeatAt: now,
      activatedAt: now,
      failedAt: null,
      stoppedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now
    });
    store.pluginRuntimeDrainAcks.push({
      id: 'drain-old-process',
      consumerKey: 'standalone-worker:binding-a',
      consumerKind: 'STANDALONE_WORKER',
      runtimeBindingId: 'binding-a',
      whatsAppAccountId: null,
      processInstanceId: 'old-process',
      startedAt: now,
      heartbeatAt: now,
      drainingAt: null,
      stoppedAt: null,
      createdAt: now
    });
    const audits: Array<Record<string, unknown>> = [];
    Object.assign(store.db, {
      waIdentity: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === 'operator-1'
          ? { id: 'operator-1', wid: '351900000001@c.us', displayName: 'Operator', aliases: [] }
          : null)
      }
    });
    const manager = new PluginManager(store.db, [], {
      record: async (entry) => { audits.push(entry as unknown as Record<string, unknown>); }
    }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true,
      ...removalCoordinatorOptions(store)
    });
    await manager.installSource('directory', sourceDir);

    const started = await manager.remove('vendor.abandonable');
    expect(started).toMatchObject({ kind: 'removing' });
    const removal = store.pluginInstallations[0]!.removalStateJson;
    Object.assign(store.pluginRuntimeActivations[0]!, {
      processInstanceId: 'replacement-process',
      state: 'ACTIVE',
      targetRevision: removal.target.revision,
      targetFingerprint: removal.target.fingerprint,
      loadedRevision: removal.target.revision,
      loadedFingerprint: removal.target.fingerprint,
      heartbeatAt: new Date()
    });

    await expect(manager.remove('vendor.abandonable')).resolves.toMatchObject({
      kind: 'removing',
      pendingConsumers: [expect.objectContaining({
        expectedProcessInstanceId: 'old-process',
        detail: expect.stringContaining('STOPPED')
      })]
    });
    await expect(manager.abandonRemovalConsumers('vendor.abandonable', {
      consumers: [{ consumerKey: 'standalone-worker:binding-a', processInstanceId: 'old-process' }],
      actorIdentityId: 'missing-operator'
    })).rejects.toThrow('Authoritative identity missing-operator is unavailable.');
    expect(store.pluginInstallations[0]!.removalStateJson.abandonedConsumers).toEqual([]);
    await expect(manager.abandonRemovalConsumers('vendor.abandonable', {
      consumers: [{ consumerKey: 'standalone-worker:binding-a', processInstanceId: 'old-process' }],
      actorIdentityId: 'operator-1'
    })).resolves.toMatchObject({
      kind: 'updated',
      abandonedConsumers: [{
        consumerKey: 'standalone-worker:binding-a',
        processInstanceId: 'old-process'
      }]
    });
    await expect(manager.abandonRemovalConsumers('vendor.abandonable', {
      consumers: [{ consumerKey: 'standalone-worker:binding-a', processInstanceId: 'old-process' }],
      actorIdentityId: 'operator-1'
    })).resolves.toMatchObject({ kind: 'updated', abandonedConsumers: [] });
    await expect(manager.remove('vendor.abandonable')).resolves.toMatchObject({ kind: 'removed' });
    expect(audits.filter((entry) => entry.action === 'plugin.removal.consumer_abandoned')).toEqual([
      expect.objectContaining({
        actorIdentityId: 'operator-1',
        targetJson: expect.objectContaining({
          abandonedConsumers: [{
            consumerKey: 'standalone-worker:binding-a',
            processInstanceId: 'old-process'
          }]
        })
      })
    ]);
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

  it('installs beside an unwritable legacy staging directory and cleans its temporary package', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    const archiveDir = tempDir();
    const legacyTempDir = path.join(installDir, '.tmp');
    mkdirSync(legacyTempDir);
    chmodSync(legacyTempDir, 0o555);
    const legacyMode = statSync(legacyTempDir).mode & 0o777;
    createPluginPackage(sourceDir, { pluginId: 'vendor.remote', version: '1.0.0' });
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'remote.tgz'));
    const store = createPluginDb();
    const manager = registryArchiveManager({
      store,
      installDir,
      uri: 'https://plugins.example.test/vendor.remote-1.0.0.tgz',
      checksumSha256: sha256File(archivePath),
      fetchImpl: archiveFetch(archivePath)
    });

    try {
      await expect(manager.install('vendor.remote')).resolves.toMatchObject({
        pluginId: 'vendor.remote',
        version: '1.0.0'
      });
      expect(statSync(legacyTempDir).mode & 0o777).toBe(legacyMode);
      expect(store.pluginInstallations[0]!.installedPath).toContain(`${path.sep}.artifacts${path.sep}vendor.remote${path.sep}1.0.0${path.sep}`);
      expect(existsSync(store.pluginInstallations[0]!.installedPath)).toBe(true);
      expect(readdirSync(installDir).filter((entry) => entry.startsWith('.tmp-plugin-'))).toEqual([]);
    } finally {
      chmodSync(legacyTempDir, 0o755);
    }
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
          author: { name: 'Test Maintainers' },
          trust: 'official',
          versions: [{ roles: [], hostContracts: [],
            version: '1.0.0',
            sdkVersion: '0.4.0',
            coreApiRange: '>=0.1.0',
            source: { kind: 'directory', uri: pathToFileURL(sourceDir).href },
            commands: ['/catalog-test run'],
            eventSubscriptions: [],
            requiredPermissions: [],
            requiredBotCapabilities: [],
            dangerousActions: [],
            backgroundJobs: [],
            backgroundJobAvailability: 'enabled',
            cancellation: { workflows: [] },
            externalActions: [],
            services: [],
            dependencies: [],
            integrations: [],
            databases: [],
            ownedData: []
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
    expect(readdirSync(installDir).filter((entry) => entry.startsWith('.tmp-plugin-'))).toEqual([]);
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

function removalDatabaseDeclarations(): PluginDatabaseManifest[] {
  return [{
    name: 'catalog',
    engine: 'sqlite',
    binding: 'account',
    migrations: 'migrations/catalog'
  }];
}

function removalLifecyclePlugin(
  databases: PluginDatabaseManifest[],
  onRemove: NonNullable<NonNullable<BotPlugin['lifecycle']>['onRemove']>
): BotPlugin {
  return {
    manifest: validatePluginManifest({
      pluginId: 'official.removal-lifecycle',
      name: 'Removal Lifecycle',
      author: { name: 'Test Maintainers' },
      kind: 'managed_group',
      version: '1.0.0',
      coreApiRange: '>=0.1.0',
      messageNamespace: 'official.removal-lifecycle',
      descriptionKey: 'official.removal-lifecycle.description',
      defaultMessages: {
        'official.removal-lifecycle.description': 'Removal lifecycle test plugin.'
      },
      commands: ['/removal-lifecycle run'],
      requiredPermissions: [],
      requiredBotCapabilities: [],
      configSchema: z.object({}),
      dangerousActions: [],
      backgroundJobs: [],
      cancellation: { workflows: [] },
      databases
    }),
    lifecycle: { onRemove }
  };
}

function removalCoordinatorOptions(store: ReturnType<typeof createPluginDb>) {
  return {
    coordinatePluginRemoval: createDurablePluginRemovalCoordinator(store.db),
    requestRuntimeActivation: vi.fn(async () => {
      const revision = Number(store.pluginRuntimeRevision?.revision ?? 0) + 1;
      store.pluginRuntimeRevision = {
        id: 'global',
        revision,
        desiredFingerprint: `removal-fingerprint-${revision}`
      };
      return {
        desiredRevision: revision,
        activateAfter: new Date(),
        revisionChanged: true,
        coalesced: false
      };
    })
  };
}

function seedStoppedAccountRuntime(
  store: ReturnType<typeof createPluginDb>,
  whatsAppAccountId: string
): void {
  const now = new Date();
  store.pluginRuntimeActivations.push({
    consumerKey: `account-runtime:${whatsAppAccountId}`,
    consumerKind: 'ACCOUNT_RUNTIME',
    runtimeBindingId: `binding-${whatsAppAccountId}`,
    whatsAppAccountId,
    processInstanceId: `stopped-${whatsAppAccountId}`,
    targetRevision: 1,
    targetFingerprint: 'stopped',
    loadedRevision: 1,
    loadedFingerprint: 'stopped',
    effectiveFingerprint: null,
    state: 'STOPPED',
    startedAt: now,
    heartbeatAt: now,
    activatedAt: now,
    failedAt: null,
    stoppedAt: now,
    lastError: null,
    createdAt: now,
    updatedAt: now
  });
}

function removalAccountAck(
  pluginInstallationId: string,
  whatsAppAccountId: string,
  removalGeneration: string
): Record<string, unknown> {
  return {
    id: `ack-${whatsAppAccountId}`,
    pluginInstallationId,
    whatsAppAccountId,
    removalGeneration,
    consumerKey: `account-runtime:${whatsAppAccountId}`,
    processInstanceId: `cleanup-${whatsAppAccountId}`,
    releasedOwnedDataRows: 0,
    acknowledgedAt: new Date()
  };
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
        author: { name: 'Test Maintainers' },
        trust: 'verified',
        versions: [{ roles: [], hostContracts: [],
          version: '1.0.0',
          sdkVersion: '0.4.0',
          coreApiRange: '>=0.1.0',
          source: { kind: 'archive', uri: input.uri },
          checksumSha256: input.checksumSha256,
          commands: ['/remote run'],
          eventSubscriptions: [],
          requiredPermissions: [],
          requiredBotCapabilities: [],
          dangerousActions: [],
          backgroundJobs: [],
          backgroundJobAvailability: 'enabled',
          cancellation: { workflows: [] },
          externalActions: [],
          services: [],
          dependencies: [],
          integrations: [],
          databases: [],
          ownedData: []
        }]
      }]
    }],
    packageSource: new PluginPackageSourceService({
      installDir: input.installDir,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false },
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
