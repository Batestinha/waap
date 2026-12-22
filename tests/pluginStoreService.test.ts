import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import { CONSOLE_REGISTRY_CACHE_TTL_MS, PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { assistantManifest } from '../.cache/official-plugin-tests/legacy-assistant/manifest';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { createArchiveFromDirectory, createPluginDb, createPluginPackage, prepareAdoptionArchive } from './pluginLifecycleTestUtils';

const tempDirs: string[] = [];
const OPERATOR_IDENTITY_ID = 'identity-operator-console';

describe('PluginStoreService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists installed scope plugins from local metadata without loading registries or plugin code', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    store.pluginInstallations.push(installedPlugin('vendor.installed'));
    const runtimeLoad = vi.spyOn(PluginRuntimeLoader.prototype, 'loadPlugins').mockRejectedValue(new Error('Runtime unavailable'));
    const registryRead = vi.spyOn(store.db.pluginRegistrySource, 'findMany');
    const instanceRead = vi.spyOn(store.db.pluginInstance, 'findMany').mockResolvedValue([]);
    const service = new PluginStoreService(store.db, config({
      WAAPS_INDEX_URL: 'https://unavailable.example.test/index.json'
    }));

    const response = await service.getInstalledStore({ runtimeBindingId: 'runtime-1', whatsAppAccountId: 'account-1' });

    expect(response.plugins).toContainEqual(expect.objectContaining({ pluginId: 'vendor.installed', installed: true }));
    expect(response.installations).toHaveLength(1);
    expect(instanceRead).toHaveBeenCalledWith(expect.objectContaining({ where: { botProfile: { whatsAppAccountId: 'account-1' } } }));
    expect(runtimeLoad).not.toHaveBeenCalled();
    expect(registryRead).not.toHaveBeenCalled();
  });

  it('keeps overview and store reads independent of runtime loading and definition writes', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    store.pluginInstallations.push(installedPlugin('vendor.installed'));
    const runtimeLoad = vi.spyOn(PluginRuntimeLoader.prototype, 'loadPlugins').mockRejectedValue(new Error('Must not load'));
    const packageLoad = vi.spyOn(PluginRuntimeLoader.prototype, 'loadInstallation').mockRejectedValue(new Error('Must not execute'));
    const sync = vi.spyOn(PluginManager.prototype, 'syncDefinitions').mockRejectedValue(new Error('Must not sync'));
    const service = new PluginStoreService(store.db, config());
    const responses = await Promise.all([service.getStore(), service.getStore(), service.getStore()]);
    for (const response of responses) {
      expect(response.plugins).toContainEqual(expect.objectContaining({ pluginId: 'vendor.installed', installed: true }));
    }
    expect(runtimeLoad).not.toHaveBeenCalled();
    expect(packageLoad).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it('coalesces registry reads, serves stale metadata during refresh, and forces explicit checks', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    let now = 1_000;
    let release!: (response: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const service = new PluginStoreService(store.db, config({ WAAPS_INDEX_URL: 'https://registry.example.test/index.json' }), {
      fetchImpl, now: () => now
    });
    const reads = [service.getStore(), service.getStore()];
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect((fetchImpl.mock.calls[0]![1]?.signal as AbortSignal).aborted).toBe(false);
    release(new Response(JSON.stringify(registryIndex('vendor.first'))));
    await Promise.all(reads);
    await service.getStore();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += CONSOLE_REGISTRY_CACHE_TTL_MS + 1;
    const stale = await service.getStore();
    expect(stale.plugins.some((plugin) => plugin.pluginId === 'vendor.first')).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const checked = service.checkRegistrySource('official');
    await new Promise<void>((resolve) => setImmediate(resolve));
    release(new Response(JSON.stringify(registryIndex('vendor.second'))));
    await checked;
    expect((await service.getStore()).plugins.some((plugin) => plugin.pluginId === 'vendor.second')).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    fetchImpl.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    const failed = await service.checkRegistrySource('official');
    expect(failed.status.ok).toBe(false);
    const fallback = await service.getStore();
    expect(fallback.plugins.some((plugin) => plugin.pluginId === 'vendor.second')).toBe(true);
    expect(fallback.registries[0]?.ok).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('distinguishes dependencies of an installed package from its available update', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const old = { pluginId: 'vendor.shared', versionRange: '^1.0.0', optional: false };
    const next = { ...old, versionRange: '^2.0.0' };
    const integration = { pluginId: 'vendor.calendar', versionRange: '*', description: 'Publishes dates to the calendar.' };
    const manifest = { ...packageManifest('vendor.app', '1.0.0'), dependencies: [old] };
    store.pluginInstallations.push(installedPlugin('vendor.app', {version:'1.0.0',packageManifestJson:manifest}),
      installedPlugin('vendor.shared', {version:'1.4.0'}));
    const registry = registryIndex('vendor.app');
    const entry = registry.plugins[0]!;
    const file = registryFile({...registry, plugins:[{...entry, versions:[
      {...entry.versions[0], version:'2.0.0', dependencies:[next], integrations:[integration]}
    ]}]});
    vi.spyOn(PluginRuntimeLoader.prototype, 'loadInstallation').mockResolvedValue(undefined);
    const service = new PluginStoreService(store.db, config({PLUGIN_SOURCE_INDEX_PATHS:[file]}));
    const detail = await service.getPlugin('vendor.app');
    expect(detail.dependencyStatus).toMatchObject([{...old,installed:true,installedVersion:'1.4.0'}]);
    expect(detail.updateDependencyStatus).toMatchObject([{ ...next, installed: false, installedVersion: '1.4.0' }]);
    expect(detail.updateIntegrationStatus).toMatchObject([{ ...integration, installed: false }]);
    Object.assign(store.pluginInstallations[0]!, { packageManifestJson: {}, dependencyJson: [null, old] });
    const legacy = await service.getPlugin('vendor.app');
    expect(legacy.dependencyStatus).toEqual(detail.dependencyStatus);
    expect(legacy.updateDependencyStatus).toEqual(detail.updateDependencyStatus);
  });

  it('loads only the requested plugin for store detail', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    store.pluginInstallations.push(installedPlugin('vendor.selected'), installedPlugin('vendor.unrelated'));
    const runtimeLoad = vi.spyOn(PluginRuntimeLoader.prototype, 'loadPlugins').mockRejectedValue(new Error('Must not load everything'));
    const packageLoad = vi.spyOn(PluginRuntimeLoader.prototype, 'loadInstallation').mockResolvedValue(undefined);
    const service = new PluginStoreService(store.db, config());
    const response = await service.getPlugin('vendor.selected');
    expect(response.plugin?.pluginId).toBe('vendor.selected');
    expect(runtimeLoad).not.toHaveBeenCalled();
    expect(packageLoad.mock.calls.map(([installation]) => installation.pluginId)).toEqual(['vendor.selected']);
  });

  it('merges installed and registry plugins while isolating registry failures', async () => {
    const registryPath = registryFile(registryIndex('vendor.registry'));
    const missingRegistry = path.join(tempDir(), 'missing.json');
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    store.pluginInstallations.push(installedPlugin('vendor.installed'));
    registrySources(store).push({
      id: 'db-failing',
      name: 'Failing Registry',
      url: missingRegistry,
      enabled: true,
      trustLabel: 'community',
      createdAt: new Date(),
      updatedAt: new Date(),
      lastCheckedAt: null,
      lastStatus: null,
      lastError: null
    });

    const service = new PluginStoreService(store.db, config({
      WAAPS_INDEX_URL: officialCatalogPath(),
      PLUGIN_SOURCE_INDEX_PATHS: [registryPath]
    }));
    const response = await service.getStore();

    expect(response.plugins.map((plugin) => plugin.pluginId)).toEqual(expect.arrayContaining([
      'official.address-book-sync',
      'official.community-permanent-member-tag',
      'official.geocoder',
      'official.piwigo-gallery',
      'official.poll-assistant',
      'official.weather',
      'vendor.installed',
      'vendor.registry'
    ]));
    const piwigo = response.plugins.find((plugin) => plugin.pluginId === 'official.piwigo-gallery');
    expect(piwigo).toMatchObject({ installed: false, sourceSummary: 'registry', trust: 'OFFICIAL' });
    expect(piwigo?.commands).not.toContain('/cancel');
    expect(piwigo?.cancellation?.workflows.map((workflow) => workflow.id)).toEqual([
      'gallery-upload-setup',
      'gallery-upload-batch'
    ]);
    expect(response.plugins.find((plugin) => plugin.pluginId === 'official.geocoder')).toMatchObject({
      installed: false,
      sourceSummary: 'registry',
      trust: 'OFFICIAL',
      commands: [],
      eventSubscriptions: []
    });
    expect(response.plugins.find((plugin) => plugin.pluginId === 'vendor.registry')?.operatorConsole)
      .toMatchObject({ configPaths: ['enabled'] });
    expect(response.registries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'official', name: 'WAAPS', ok: true, pluginCount: 11 }),
      expect.objectContaining({ type: 'bootstrap', name: 'Plugin source 1', ok: true, pluginCount: 1 }),
      expect.objectContaining({ id: 'db-failing', ok: false, lastStatus: 'error' })
    ]));
    const imported = registrySources(store).find((source) => source.url === registryPath);
    expect(imported).toMatchObject({ name: 'Plugin source 1', enabled: true });
    await expect(service.updateRegistrySource(imported.id, { enabled: false })).resolves.toMatchObject({
      id: imported.id,
      enabled: false
    });
    await expect(service.deleteRegistrySource(imported.id)).resolves.toEqual({ ok: true, id: imported.id });
  });

  it('shows only the title and author each plugin declares about itself', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const declaredManifest = { ...packageManifest('vendor.registry', '1.0.0'), schemaVersion: 2, name: 'Installed Title',
      author: { name: 'Installed Author', url: 'https://installed.example.test' } };
    store.pluginInstallations.push(
      installedPlugin('vendor.registry', { manifestJson: declaredManifest, packageManifestJson: declaredManifest }),
      installedPlugin('vendor.legacy')
    );
    const service = new PluginStoreService(store.db, config({
      WAAPS_DISABLED: true,
      PLUGIN_SOURCE_INDEX_PATHS: [registryFile(registryIndex('vendor.registry')), registryFile(registryIndex('vendor.listed'))]
    }));
    const plugins = new Map((await service.getStore()).plugins.map(plugin => [plugin.pluginId, plugin]));

    // The installed package's declaration wins over the registry's copy of an older one.
    expect(plugins.get('vendor.registry')).toMatchObject({ name: 'Installed Title',
      author: { name: 'Installed Author', url: 'https://installed.example.test' } });
    // A package installed before declarations were required has no author; nothing is borrowed.
    expect(plugins.get('vendor.legacy')?.name).toBe('vendor.legacy');
    expect(plugins.get('vendor.legacy')?.author).toBeUndefined();
    // A plugin that isn't installed shows what its registry entry republishes.
    expect(plugins.get('vendor.listed')).toMatchObject({ installed: false, name: 'Registry Plugin',
      author: { name: 'Registry Author', url: 'https://registry.example.test/author' } });
    expect(plugins.has('official.nl-assistant')).toBe(false);
  });

  it('adds, checks, disables, and deletes DB registry sources', async () => {
    const registryPath = registryFile(registryIndex('vendor.registry'));
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const service = new PluginStoreService(store.db, config());

    await expect(service.addRegistrySource({
      name: 'Local Registry',
      url: pathToFileURL(registryPath).href,
      trustLabel: 'test'
    })).resolves.toMatchObject({ ok: true, pluginCount: 1 });

    const row = registrySources(store)[0];
    expect(row).toMatchObject({ name: 'Local Registry', enabled: true, lastStatus: 'ok' });
    await expect(service.updateRegistrySource(row.id, { enabled: false })).resolves.toMatchObject({
      id: row.id,
      enabled: false
    });
    await expect(service.checkRegistrySource(row.id)).resolves.toMatchObject({
      status: { ok: true, pluginCount: 1 }
    });
    await expect(service.deleteRegistrySource(row.id)).resolves.toEqual({ ok: true, id: row.id });
    expect(registrySources(store)).toHaveLength(0);
  });

  it('shows the replacement by name and refuses a new superseded installation', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const current = registryIndex('vendor.current');
    const retired = { ...registryIndex('vendor.retired').plugins[0]!, supersededBy: 'vendor.current' };
    const file = registryFile({ ...current, plugins: [...current.plugins, retired] });
    const service = new PluginStoreService(store.db, config({ WAAPS_DISABLED: true, PLUGIN_SOURCE_INDEX_PATHS: [file] }));
    const old = (await service.getStore()).plugins.find(row => row.pluginId === 'vendor.retired');
    expect(old).toMatchObject({ supersededBy:'vendor.current', replacementName:'Registry Plugin' });
    await expect(service.install('vendor.retired',OPERATOR_IDENTITY_ID)).rejects.toThrow('replaced by vendor.current');
  });

  it('requires an available package to install the assistant after definition sync', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const service = new PluginStoreService(store.db, config({ WAAPS_INDEX_URL: officialCatalogPath() }));
    await expect(service.install('official.nl-assistant', OPERATOR_IDENTITY_ID, assistantManifest.version))
      .rejects.toThrow(/was not found/);
    expect(store.pluginInstallations.some(item => item.pluginId === assistantManifest.pluginId)).toBe(false);
  });

  it('preserves installed plugins that are no longer bundled during definition sync', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    store.pluginInstallations.push(installedPlugin('official.piwigo-gallery', {
      version: '0.1.0',
      sourceKind: 'BUNDLED',
      sourceUri: null,
      trustLevel: 'OFFICIAL'
    }));
    const service = new PluginStoreService(store.db, config({
      WAAPS_INDEX_URL: officialCatalogPath()
    }));

    const response = await service.getStore();

    expect(store.pluginInstallations.find((row) => row.pluginId === 'official.piwigo-gallery'))
      .toMatchObject({ status: 'INSTALLED', sourceKind: 'BUNDLED', removedAt: null });
    expect(response.plugins.find((plugin) => plugin.pluginId === 'official.piwigo-gallery'))
      .toMatchObject({ installed: true, sourceSummary: 'mixed', latestCompatibleVersion: undefined });
  });

  it('keeps a removing installation visible with retry-safe purge metadata', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    store.pluginInstallations.push(installedPlugin('vendor.removing', {
      status: 'REMOVING',
      removalStateJson: {
        schemaVersion: 1,
        generation: 'removal-1',
        requestedAt: new Date().toISOString(),
        purgeData: true,
        requiresOwnedDataAcks: false,
        force: false,
        disabledPlugins: ['vendor.removing'],
        accountIds: [],
        consumers: [],
        cleanup: { state: 'pending' },
        abandonedConsumers: [],
        target: { revision: 2, fingerprint: 'target-2' }
      }
    }));
    const service = new PluginStoreService(store.db, config());

    const response = await service.getStore();

    expect(response.plugins.find((plugin) => plugin.pluginId === 'vendor.removing')).toMatchObject({
      installed: true,
      installationStatus: 'REMOVING',
      removalPending: true,
      removalPurgeData: true,
      updateAvailable: false
    });
  });

  it('reports exact pending runtime drain proofs on plugin detail', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    store.pluginInstallations.push(installedPlugin('vendor.removing', {
      status: 'REMOVING',
      removalStateJson: {
        schemaVersion: 1,
        generation: 'removal-1',
        requestedAt: new Date().toISOString(),
        purgeData: false,
        requiresOwnedDataAcks: false,
        force: false,
        disabledPlugins: ['vendor.removing'],
        accountIds: [],
        consumers: [{
          consumerKey: 'account-runtime:binding-a',
          consumerKind: 'ACCOUNT_RUNTIME',
          processInstanceId: 'process-old',
          runtimeBindingId: 'binding-a',
          whatsAppAccountId: 'account-a'
        }],
        cleanup: { state: 'pending' },
        abandonedConsumers: [],
        target: { revision: 2, fingerprint: 'target-2' }
      }
    }));
    const coordinatePluginRemoval = vi.fn(async () => ({
      kind: 'pending' as const,
      consumers: [{
        consumerKey: 'account-runtime:binding-a',
        expectedProcessInstanceId: 'process-old',
        observedProcessInstanceId: 'process-new',
        observedState: 'ACTIVE',
        detail: 'The exact snapshotted process has not recorded a durable STOPPED acknowledgement.'
      }],
      accounts: []
    }));
    const service = new PluginStoreService(store.db, config(), { coordinatePluginRemoval });

    const response = await service.getPlugin('vendor.removing');

    expect(response.removalStatus).toMatchObject({
      removalGeneration: 'removal-1',
      purgeData: false,
      targetRevision: 2,
      totalSnapshotConsumers: 1,
      abandonedConsumerCount: 0,
      readyToFinalize: false,
      pendingConsumers: [expect.objectContaining({
        expectedProcessInstanceId: 'process-old',
        observedProcessInstanceId: 'process-new'
      })]
    });
    expect(coordinatePluginRemoval).toHaveBeenCalledOnce();
  });

  it('forwards exact removal abandonment through the canonical operator identity', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const abandon = vi.spyOn(PluginManager.prototype, 'abandonRemovalConsumers').mockResolvedValue({
      kind: 'updated',
      pluginId: 'vendor.removing',
      removalGeneration: 'removal-1',
      abandonedConsumers: [{ consumerKey: 'account-runtime:binding-a', processInstanceId: 'process-old' }]
    });
    const service = new PluginStoreService(store.db, config());

    await expect(service.abandonRemovalConsumer(
      'vendor.removing',
      OPERATOR_IDENTITY_ID,
      'account-runtime:binding-a',
      'process-old'
    )).resolves.toMatchObject({ kind: 'updated' });

    expect(abandon).toHaveBeenCalledWith('vendor.removing', {
      consumers: [{ consumerKey: 'account-runtime:binding-a', processInstanceId: 'process-old' }],
      actorIdentityId: OPERATOR_IDENTITY_ID
    });

    await expect(service.abandonRemovalConsumers(
      'vendor.removing',
      OPERATOR_IDENTITY_ID,
      [
        { consumerKey: 'account-runtime:binding-a', processInstanceId: 'process-old' },
        { consumerKey: 'account-runtime:binding-a', processInstanceId: 'process-older' }
      ]
    )).resolves.toMatchObject({ kind: 'updated' });
    expect(abandon).toHaveBeenLastCalledWith('vendor.removing', {
      consumers: [
        { consumerKey: 'account-runtime:binding-a', processInstanceId: 'process-old' },
        { consumerKey: 'account-runtime:binding-a', processInstanceId: 'process-older' }
      ],
      actorIdentityId: OPERATOR_IDENTITY_ID
    });
  });

  it('loads only the selected console provider and excludes plugins being removed', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    for (const pluginId of ['official.weather', 'official.piwigo-gallery']) {
      store.pluginInstallations.push(await verifiedInstallation(pluginId));
    }
    const load = vi.spyOn(PluginRuntimeLoader.prototype, 'loadInstallation');
    const service = new PluginStoreService(store.db, config({ WAAPS_INDEX_URL: officialCatalogPath() }));
    const context = { whatsAppAccountId: 'test-bot', runtimeBindingId: 'test-binding' };
    const provider = await service.consolePlugin('official.weather', context);

    expect(provider?.source.plugin.manifest.pluginId).toBe('official.weather');
    expect(provider?.manager).toBeInstanceOf(PluginManager);
    expect(load.mock.calls.map(([installation]) => installation.pluginId)).toEqual(['official.weather']);
    store.pluginInstallations[0]!.status = 'REMOVING';
    expect(await service.consolePlugin('official.weather', context)).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('enables an official plugin using its verified archive manifest', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    store.pluginInstallations.push(await verifiedInstallation('official.piwigo-gallery'));
    const service = new PluginStoreService(store.db, config({
      WAAPS_INDEX_URL: officialCatalogPath()
    }));

    await expect(service.enable('official.piwigo-gallery', 'scope-1', {
      whatsAppAccountId: 'test-bot',
      runtimeBindingId: 'test-binding'
    })).resolves.toMatchObject({
      ok: true,
      pluginId: 'official.piwigo-gallery',
      enabled: true
    });

    expect(store.pluginInstances).toEqual([
      expect.objectContaining({
        pluginId: 'official.piwigo-gallery',
        botProfileId: 'scope-1',
        enabled: true,
        configJson: expect.objectContaining({ enabled: true })
      })
    ]);
  });

  it('loads configured official registry as a managed catalog source', async () => {
    const registryPath = registryFile(registryIndex('vendor.official'));
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const service = new PluginStoreService(store.db, config({
      WAAPS_INDEX_URL: registryPath
    }));

    const response = await service.getStore();

    expect(response.registries).toContainEqual(expect.objectContaining({
      id: 'official',
      type: 'official',
      mutable: false,
      ok: true,
      pluginCount: 1
    }));
    expect(response.plugins.map((plugin) => plugin.pluginId)).toContain('vendor.official');
    await expect(service.updateRegistrySource('official', { enabled: false })).rejects.toThrow('managed by configuration');
    await expect(service.deleteRegistrySource('official')).rejects.toThrow('managed by configuration');
  });

  it('allows sideloads without a sideload policy toggle', async () => {
    const sourceDir = tempDir();
    const archiveDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.sideload', version: '1.0.0' });
    const archivePath = createArchiveFromDirectory(sourceDir, path.join(archiveDir, 'sideload.tgz'));
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const service = new PluginStoreService(store.db, config({
      PLUGIN_ALLOW_SIDELOAD: false,
      PLUGIN_INSTALL_DIR: installDir
    }));

    await expect(service.sideload({
      sourceKind: 'archive',
      sourceUri: archivePath,
      trustLevel: 'UNSAFE'
    }, OPERATOR_IDENTITY_ID)).resolves.toMatchObject({
      pluginId: 'vendor.sideload',
      version: '1.0.0',
      status: 'INSTALLED',
      trustLevel: 'UNSAFE',
      runtimeActivation: {
        desiredRevision: 1,
        revisionChanged: true
      }
    });
  });

  it('reports desired and loaded plugin revisions for the selected runtime', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const state = (store as any).pluginRuntimeState as {
      revision: any;
      activations: any[];
    };
    state.revision = {
      id: 'global',
      revision: 7,
      desiredFingerprint: 'desired-7',
      reason: 'plugin.update',
      changeMetadataJson: { pluginIds: ['vendor.weather'] },
      requestedBy: OPERATOR_IDENTITY_ID,
      requestedAt: new Date('2026-08-06T12:00:00.000Z'),
      activateAfter: new Date('2026-08-06T12:00:05.000Z'),
      createdAt: new Date('2026-08-06T11:00:00.000Z'),
      updatedAt: new Date('2026-08-06T12:00:00.000Z')
    };
    state.activations.push(
      pluginRuntimeActivation('account-runtime:binding-a', 'binding-a', {
        state: 'ACTIVE',
        loadedRevision: 6,
        targetRevision: 6
      }),
      pluginRuntimeActivation('account-runtime:binding-b', 'binding-b', {
        state: 'ACTIVE',
        loadedRevision: 7,
        targetRevision: 7
      })
    );
    const service = new PluginStoreService(store.db, config(), { now: () => Date.parse('2026-08-06T12:00:20.000Z') });

    const response = await service.getStore({
      whatsAppAccountId: 'account-a',
      runtimeBindingId: 'binding-a'
    });

    expect(response.runtimeActivation).toEqual({
      desiredRevision: 7,
      reason: 'plugin.update',
      requestedAt: '2026-08-06T12:00:00.000Z',
      activateAfter: '2026-08-06T12:00:05.000Z',
      pending: true,
      failed: false,
      consumers: [expect.objectContaining({
        consumerKey: 'account-runtime:binding-a',
        label: 'Account runtime binding-a',
        runtimeBindingId: 'binding-a',
        loadedRevision: 6,
        targetRevision: 6,
        pending: true
      })]
    });
  });

  it('warns about legacy consumers outside the selected binding and ignores stale worker versions', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const state = (store as any).pluginRuntimeState;
    const context = { whatsAppAccountId: 'account-a', runtimeBindingId: 'binding-a' };
    state.activations.push(
      { ...pluginRuntimeActivation('account-runtime:binding-a', 'binding-a', {}), processInstanceId: 'worker-current' },
      pluginRuntimeActivation('account-runtime:binding-b', 'binding-b', {})
    );
    const service = new PluginStoreService(store.db, config(), { now: () => Date.parse('2026-08-06T12:00:20.000Z') });
    const valueJson = { generation: 'worker-stale', versions: { sample: '1.0.0' } };
    store.db.botSetting.findMany = vi.fn(async () => [
      { key: 'plugin.worker.inventory.account-runtime:binding-a', valueJson }
    ]) as never;
    const mixed = (await service.getStore(context)).runtimeActivation.consumers;
    expect(mixed).toHaveLength(1);
    expect(mixed[0]?.liveReload).toBe(false);
    expect(mixed[0]?.versions).toBeUndefined();
    state.activations[1].processInstanceId = 'worker-two';
    valueJson.generation = 'worker-current';
    const ready = (await service.getStore(context)).runtimeActivation.consumers;
    expect(ready[0]).toMatchObject({ liveReload: true, versions: { sample: '1.0.0' } });
  });

  it('does not count a stopped or silent runtime as waiting for the desired revision', async () => {
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const state = (store as any).pluginRuntimeState as {
      revision: any;
      activations: any[];
    };
    state.revision = {
      id: 'global',
      revision: 7,
      desiredFingerprint: 'desired-7',
      reason: 'plugin.update',
      changeMetadataJson: { pluginIds: ['vendor.weather'] },
      requestedBy: OPERATOR_IDENTITY_ID,
      requestedAt: new Date('2026-08-06T12:00:00.000Z'),
      activateAfter: new Date('2026-08-06T12:00:05.000Z'),
      createdAt: new Date('2026-08-06T11:00:00.000Z'),
      updatedAt: new Date('2026-08-06T12:00:00.000Z')
    };
    state.activations.push(
      // Stopped by the lifecycle broker: the row still says ACTIVE at the old revision, with no stoppedAt.
      pluginRuntimeActivation('account-runtime:binding-a', 'binding-a', {
        state: 'ACTIVE',
        loadedRevision: 6,
        targetRevision: 6,
        heartbeatAt: new Date('2026-08-06T12:00:10.000Z')
      }),
      pluginRuntimeActivation('account-runtime:binding-b', 'binding-b', {
        state: 'STOPPED',
        loadedRevision: 6,
        targetRevision: 7,
        heartbeatAt: new Date('2026-08-06T12:09:50.000Z'),
        stoppedAt: new Date('2026-08-06T12:09:50.000Z')
      })
    );
    const service = new PluginStoreService(store.db, config(), { now: () => Date.parse('2026-08-06T12:10:00.000Z') });

    const silent = await service.getStore({ whatsAppAccountId: 'account-a', runtimeBindingId: 'binding-a' });
    const stopped = await service.getStore({ whatsAppAccountId: 'account-b', runtimeBindingId: 'binding-b' });

    expect(silent.runtimeActivation).toMatchObject({
      desiredRevision: 7,
      pending: false,
      failed: false,
      consumers: [expect.objectContaining({
        consumerKey: 'account-runtime:binding-a',
        state: 'ACTIVE',
        loadedRevision: 6,
        running: false,
        heartbeatAt: '2026-08-06T12:00:10.000Z',
        pending: false
      })]
    });
    expect(stopped.runtimeActivation).toMatchObject({
      pending: false,
      consumers: [expect.objectContaining({
        consumerKey: 'account-runtime:binding-b',
        state: 'STOPPED',
        running: false,
        pending: false
      })]
    });
  });

  it('loads trusted installed runtime manifests for scope enable and config after service restart', async () => {
    const sourceDir = tempDir();
    const installDir = tempDir();
    createPluginPackage(sourceDir, { pluginId: 'vendor.restart', version: '1.0.0' });
    const store = createPluginDb();
    addPluginStoreDbModels(store);
    const installer = new PluginManager(store.db, [], { record: async () => undefined }, {
      installDir,
      allowSideload: true,
      allowLocalDev: true
    });
    await installer.installSource('directory', sourceDir);

    const restartedService = new PluginStoreService(store.db, config({
      PLUGIN_INSTALL_DIR: installDir,
      PLUGIN_ALLOW_LOCAL_DEV: true
    }));
    const runtimeContext = { whatsAppAccountId: 'test-bot', runtimeBindingId: 'test-binding' };
    await expect(restartedService.enable('vendor.restart', 'scope-1', runtimeContext)).resolves.toMatchObject({
      ok: true,
      enabled: true
    });
    await expect(restartedService.configure('vendor.restart', 'scope-1', { enabled: true }, runtimeContext)).resolves.toMatchObject({
      ok: true
    });
    expect(store.pluginInstances).toEqual([
      expect.objectContaining({
        pluginId: 'vendor.restart',
        botProfileId: 'scope-1',
        enabled: true,
        configJson: { enabled: true }
      })
    ]);
  });
});

function addPluginStoreDbModels(store: ReturnType<typeof createPluginDb>): void {
  const sources: any[] = [];
  const pluginRuntimeState: { revision: any; activations: any[] } = {
    revision: null,
    activations: []
  };
  (store as any).pluginRegistrySources = sources;
  (store as any).pluginRuntimeState = pluginRuntimeState;
  (store.db as any).pluginRegistrySource = {
    findMany: vi.fn(async () => sources),
    create: vi.fn(async ({ data }: { data: any }) => {
      const row = {
        id: `registry-${sources.length + 1}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        lastCheckedAt: null,
        lastStatus: null,
        lastError: null,
        ...data
      };
      sources.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: any }) => {
      const row = sources.find((candidate) => candidate.id === where.id);
      if (!row) throw new Error(`missing registry ${where.id}`);
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    }),
    delete: vi.fn(async ({ where }: { where: { id: string } }) => {
      const index = sources.findIndex((candidate) => candidate.id === where.id);
      if (index < 0) throw new Error(`missing registry ${where.id}`);
      const [row] = sources.splice(index, 1);
      return row;
    })
  };
  (store.db as any).auditLog = {
    findMany: vi.fn(async () => []),
    create: vi.fn(async ({ data }: { data: any }) => ({ id: 'audit-1', createdAt: new Date(), ...data }))
  };
  (store.db as any).waIdentity = {
    findUnique: vi.fn(async ({ where }: { where: { id?: string | undefined } }) =>
      where.id === OPERATOR_IDENTITY_ID
        ? {
            id: OPERATOR_IDENTITY_ID,
            wid: 'operator-console@system',
            displayName: 'Operator Console',
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
            aliases: []
          }
        : null)
  };
  (store.db as any).pluginRuntimeRevision = {
    findUnique: vi.fn(async () => pluginRuntimeState.revision),
    create: vi.fn(async ({ data }: { data: any }) => {
      const now = new Date();
      pluginRuntimeState.revision = {
        createdAt: now,
        updatedAt: now,
        ...data
      };
      return pluginRuntimeState.revision;
    }),
    update: vi.fn(async ({ data }: { data: any }) => {
      if (!pluginRuntimeState.revision) throw new Error('missing plugin runtime revision');
      const revision = typeof data.revision?.increment === 'number'
        ? pluginRuntimeState.revision.revision + data.revision.increment
        : data.revision ?? pluginRuntimeState.revision.revision;
      pluginRuntimeState.revision = {
        ...pluginRuntimeState.revision,
        ...data,
        revision,
        updatedAt: new Date()
      };
      return pluginRuntimeState.revision;
    })
  };
  (store.db as any).pluginRuntimeActivation = {
    findMany: vi.fn(async ({ where }: { where?: { runtimeBindingId?: string } } = {}) =>
      pluginRuntimeState.activations.filter((activation) =>
        !where?.runtimeBindingId || activation.runtimeBindingId === where.runtimeBindingId
      ))
  };
}

function pluginRuntimeActivation(
  consumerKey: string,
  runtimeBindingId: string,
  overrides: Record<string, unknown> = {}
) {
  const now = new Date('2026-08-06T12:00:10.000Z');
  return {
    consumerKey,
    consumerKind: 'ACCOUNT_RUNTIME',
    runtimeBindingId,
    whatsAppAccountId: `account-${runtimeBindingId}`,
    processInstanceId: `process-${runtimeBindingId}`,
    targetRevision: 1,
    targetFingerprint: 'target',
    loadedRevision: null,
    loadedFingerprint: null,
    effectiveFingerprint: null,
    state: 'LOADING',
    startedAt: now,
    heartbeatAt: now,
    activatedAt: null,
    failedAt: null,
    stoppedAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function registrySources(store: ReturnType<typeof createPluginDb>): any[] {
  return (store as any).pluginRegistrySources;
}

function installedPlugin(pluginId: string, overrides: Record<string, unknown> = {}) {
  const version = typeof overrides.version === 'string' ? overrides.version : '1.0.0';
  const manifest = packageManifest(pluginId, version);
  return {
    id: `installation-${pluginId}`,
    pluginId,
    version,
    status: 'INSTALLED',
    sourceKind: 'ARCHIVE',
    sourceUri: 'https://plugins.example.test/plugin.tgz',
    installedPath: null,
    packageName: null,
    checksumSha256: 'a'.repeat(64),
            trustLevel: 'UNSAFE',
    manifestJson: manifest,
    packageManifestJson: manifest,
    compatibilityJson: { coreApiRange: '>=0.1.0', compatible: true },
    dependencyJson: [],
    dataVersion: null,
    installedAt: new Date(),
    updatedAt: new Date(),
    removedAt: null,
    lastVerifiedAt: null,
    lastError: null,
    ...overrides
  };
}

function officialCatalogPath(): string {
  return path.join(process.cwd(), '.cache/official-plugin-tests/index.json');
}

function registryFile(value: unknown): string {
  const dir = tempDir();
  const file = path.join(dir, 'index.json');
  writeFileSync(file, JSON.stringify(value, null, 2));
  return file;
}

function registryIndex(pluginId: string) {
  return {
    schemaVersion: 1,
    registryName: 'test',
    generatedAt: '2026-06-12T00:00:00.000Z',
    plugins: [{
      pluginId,
      name: 'Registry Plugin',
      description: 'Plugin from a registry',
      author: { name: 'Registry Author', url: 'https://registry.example.test/author' },
      trust: 'verified',
      versions: [{
        version: '1.0.0',
        sdkVersion: '0.4.0',
        coreApiRange: '>=0.1.0',
        source: { kind: 'archive', uri: 'https://plugins.example.test/registry.tgz' },
        checksumSha256: 'b'.repeat(64),
        commands: ['/registry run'],
        eventSubscriptions: [],
        requiredPermissions: ['plugin.registry.permission'],
        requiredBotCapabilities: [],
        dangerousActions: ['message.sendText'],
        backgroundJobs: [],
        cancellation: { workflows: [] },
        dependencies: [],
        integrations: [],
        operatorConsole: {
          configPaths: ['enabled'],
          controls: [{
            path: 'enabled',
            label: 'Enabled',
            description: 'Enable registry plugin behavior.',
            order: 10,
            schema: { type: 'boolean' },
            ui: { widget: 'toggle', helpText: 'Enable registry plugin behavior.' }
          }],
          internalConfigPaths: []
        }
      }]
    }]
  };
}

function packageManifest(pluginId: string, version: string) {
  return {
    schemaVersion: 1,
    pluginId,
    name: pluginId,
    description: `${pluginId} description`,
    kind: 'managed_group',
    version,
    coreApiRange: '>=0.1.0',
    entrypoint: 'dist/index.js',
    messageNamespace: pluginId,
    descriptionKey: `${pluginId}.description`,
    commands: [`/${pluginId.split('.').at(-1)} run`],
    eventSubscriptions: [],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    dependencies: []
  };
}

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    NODE_ENV: 'test',
    WABP_ARCHIVE_PUBLIC_URL: '',
    WABP_DEFAULT_SEARXNG_URL: '',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'test-account',
    RUNTIME_BINDING_ID: 'test-binding',
    WHATSAPP_ACCOUNT_ID: 'test-bot',
    WA_AUTH_STRATEGY: 'local',
    WA_LOCAL_AUTH_PATH: '/app/data/wwebjs_auth',
    WA_LINK_METHOD: 'pairing_code',
    WA_PAIRING_PHONE_NUMBER: '',
    WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
    WA_PAIRING_CODE_INTERVAL_MS: 180000,
    WA_WHATSMEOW_DAEMON_URL: 'http://127.0.0.1:32145',
    WA_WHATSMEOW_DAEMON_COMMAND: '/usr/local/bin/wabp-whatsmeow-daemon',
    WA_WHATSMEOW_STORE_DSN: '',
    WA_WHATSMEOW_RESET_AUTH_ON_START: false,
    WA_WEB_FEATURE_IDLE_TIMEOUT_MS: 300000,
    WA_WEB_FEATURE_START_TIMEOUT_MS: 120000,
    WA_TRANSPORT_RAW_ERROR_LOG: 'off',
    WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000,
    WA_REMOTE_AUTH_STORE_MODULE: '',
    WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: 300000,
    APP_HOST: '127.0.0.1',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    PIWIGO_GALLERY_DEFAULT_BASE_URL: '',
    TOPOMARE_OIDC_ISSUER: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
    TOPOMARE_WABP_PROVIDER_NAMESPACE: '',
    TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: '',
    PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
    TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
    TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
    TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2500,
    topomareWabpGalleryServiceOidcClientSecret: '',
    piwigoCalendarPublicationSecret: '',
    topomareMfaWhatsappBearerToken: '',
    topomareMfaWhatsappFingerprintKey: '',
    BOT_INTERNAL_ADMIN_TOKEN: '',
    BOT_INTERNAL_ADMIN_TOKEN_FILE: '',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    MEDIA_STORAGE_DIR: '/app/data/media-storage',
    PLUGIN_INSTALL_DIR: '/app/data/plugin-installations',
    PLUGIN_DATABASE_DIR: '/app/data/plugin-databases',
    WAAPS_INDEX_URL: '',
    WAAPS_DISABLED: false,
    PLUGIN_SOURCE_INDEX_PATHS: [],
    PLUGIN_ALLOW_SIDELOAD: false,
    PLUGIN_ALLOW_LOCAL_DEV: false,
    PLUGIN_ALLOW_UNVERIFIED_LOAD: false,
    PLUGIN_MAX_PACKAGE_BYTES: 52428800,
    LOG_LEVEL: 'silent',
    ...overrides
  };
}

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-plugin-store-'));
  tempDirs.push(dir);
  return dir;
}

async function verifiedInstallation(pluginId: string) {
  const prepared = await prepareAdoptionArchive(tempDir(), pluginId, '2.0.0');
  return installedPlugin(pluginId, {
    version: prepared.packageManifest.version, sourceUri: prepared.sourceUri, sourceKind: prepared.sourceKind,
    installedPath: prepared.packageDir, checksumSha256: prepared.checksumSha256,
    trustLevel: prepared.trustLevel, packageManifestJson: prepared.packageManifest
  });
}
