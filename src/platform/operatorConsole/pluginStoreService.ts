import { workerInventoryKey } from '../pluginRuntime/runtime/pluginRuntimeRevisionService';
import { storeName } from './brand';
import { crewPluginDataHome } from '../governance/crews/crewPluginData';
import type { PluginUpdateResult, ReviewedPluginUpdate } from './types';
import { PluginUpdates, withPluginUpdateLock } from './pluginUpdates';
import { loadConsolePluginSource } from './consolePluginSource';
import {
  PluginInstallationStatus,
  type PluginInstallation,
  type PluginRegistrySource,
  type PluginRuntimeActivation,
  type PluginTrustLevel,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../db/prisma';
import type { AppConfig } from '../config/runtimeConfig';
import { PLUGIN_CORE_API_VERSION } from '../pluginRuntime/coreApiVersion';
import type { PluginAuthor, PluginCancellationManifest, PluginDependency, PluginIntegration, PluginManifest } from '../pluginRuntime/manifest';
import { BUNDLED_PLUGIN_SOURCES, BUNDLED_PLUGINS } from '../pluginRuntime/registry';
import { compareSemver, satisfiesSemverRange } from '../pluginRuntime/semver';
import { PrismaAuditLogger } from '../audit/auditLog';
import {
  loadPluginRegistryIndex,
  registryVersions,
  type PluginRegistryIndex,
  type RegistryPluginEntry,
  type RegistryPluginVersion,
  type RegistryVersionSelection
} from '../pluginRuntime/manager/pluginRegistryIndex';
import {
  pluginPackageManifestSchema,
  type PluginPackageManifest
} from '../pluginRuntime/manager/pluginPackageManifest';
import type { PluginOperatorConsoleMetadata } from '../pluginRuntime/manager/pluginOperatorConsoleMetadata';
import {
  PluginRuntimeLoader,
  type LoadedPluginRecord
} from '../pluginRuntime/manager/pluginRuntimeLoader';
import {
  dependenciesFromInstallation,
  PluginManager
} from '../pluginRuntime/manager/pluginManager';
import {
  createDurablePluginRemovalCoordinator,
  PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS,
  pluginRemovalStateSchema,
  type PluginRemovalCoordinator,
  type PluginRemovalPendingAccount,
  type PluginRemovalPendingConsumer
} from '../pluginRuntime/manager/pluginRemovalState';
import {
  pluginLoadPolicyFromConfig,
  pluginManagerOptionsFromConfig
} from '../pluginRuntime/manager/pluginConfig';
import { isTrustLevelLoadable } from '../pluginRuntime/manager/pluginTrust';
import { migrateOfficialPluginIds } from '../pluginRuntime/manager/officialPluginIdMigration';
import { createPluginRuntimeActivationRequester } from '../pluginRuntime/runtime/pluginRuntimeActivationSession';
import { PluginRuntimeRevisionService } from '../pluginRuntime/runtime/pluginRuntimeRevisionService';

type RegistrySourceType = 'official' | 'bootstrap' | 'custom';
type SourceSummary = 'bundled' | 'registry' | 'installed-only' | 'mixed';

export const CONSOLE_REGISTRY_CACHE_TTL_MS = 5 * 60_000;
const CONSOLE_REGISTRY_FAILURE_TTL_MS = 30_000;
const CONSOLE_REGISTRY_TIMEOUT_MS = 5_000;

export interface OperatorConsoleRegistrySource {
  id: string;
  type: RegistrySourceType;
  name?: string | null | undefined;
  url: string;
  enabled: boolean;
  mutable: boolean;
  trustLabel?: string | null | undefined;
  lastCheckedAt?: string | null | undefined;
  lastStatus?: string | null | undefined;
  lastError?: string | null | undefined;
}

export interface OperatorConsoleRegistryStatus extends OperatorConsoleRegistrySource {
  ok: boolean;
  pluginCount: number;
  registryName?: string | undefined;
}

/** Store responses keep the stored name `profileId` for a plugin instance's Bot Profile, as before the rename. */
function storedInstanceRow<T extends { botProfileId: string }>({ botProfileId, ...row }: T): Omit<T, 'botProfileId'> & { profileId: string } {
  return { ...row, profileId: botProfileId };
}

export interface PluginStoreResponse {
  generatedAt: string;
  coreApiVersion: string;
  policy: {
    allowSideload: boolean;
    allowLocalDev: boolean;
    allowUnverifiedLoad: boolean;
  };
  registries: OperatorConsoleRegistryStatus[];
  plugins: StorePluginRow[];
  installations: PluginInstallation[];
  instances: Array<Record<string, unknown>>;
  skippedRuntimePlugins: Array<{ pluginId: string; reason: string }>;
  runtimeActivation: OperatorConsolePluginRuntimeActivationSummary;
}

export interface OperatorConsolePluginRuntimeActivationSummary {
  desiredRevision: number | null;
  reason: string | null;
  requestedAt: string | null;
  activateAfter: string | null;
  pending: boolean;
  failed: boolean;
  consumers: OperatorConsolePluginRuntimeActivationConsumer[];
}

export interface OperatorConsolePluginRuntimeActivationConsumer {
  liveReload?: boolean;
  versions?: Record<string, string>;
  consumerKey: string;
  consumerKind: 'ACCOUNT_RUNTIME' | 'STANDALONE_WORKER';
  label: string;
  runtimeBindingId: string | null;
  whatsAppAccountId: string | null;
  state: 'LOADING' | 'ACTIVE' | 'DRAINING' | 'FAILED' | 'STOPPED';
  loadedRevision: number | null;
  targetRevision: number;
  lastError: string | null;
  /** The process reported a heartbeat within the freshness window and has not stopped. */
  running: boolean;
  heartbeatAt: string;
  pending: boolean;
}

export interface StorePluginRow {
  pluginId: string;
  name: string;
  description: string;
  /** Declared by the plugin itself; undefined only for packages installed before declarations were required. */
  author?: PluginAuthor | undefined;
  category?: string | undefined;
  tags?: string[] | undefined;
  iconUrl?: string | undefined;
  screenshots?: string[] | undefined;
  homepageUrl?: string | undefined;
  docsUrl?: string | undefined;
  changelogUrl?: string | undefined;
  supportUrl?: string | undefined;
  sourceSummary: SourceSummary;
  registryNames: string[];
  latestVersion?: string | undefined;
  latestCompatibleVersion?: string | undefined;
  compatible: boolean;
  coreApiRange?: string | undefined;
  installed: boolean;
  installationStatus?: PluginInstallationStatus | undefined;
  removalPending: boolean;
  removalPurgeData?: boolean | undefined;
  installedVersion?: string | undefined;
  installedTrustLevel?: PluginTrustLevel | undefined;
  installedSourceKind?: string | undefined;
  installedAt?: Date | undefined;
  lastVerifiedAt?: Date | null | undefined;
  updateAvailable: boolean;
  enabledScopeCount: number;
  hasChecksum: boolean;
  trust: string;
  commands: string[];
  eventSubscriptions: string[];
  requiredPermissions: string[];
  requiredBotCapabilities: string[];
  dangerousActions: string[];
  backgroundJobs: string[];
  cancellation?: PluginCancellationManifest | undefined;
  dependencies: PluginDependency[];
  integrations: PluginIntegration[];
  operatorConsole?: PluginOperatorConsoleMetadata | undefined;
  installBlockedReason?: string | undefined;
  supersededBy?: string | undefined;
  replacementName?: string | undefined;
}

export interface OperatorConsolePluginRemovalStatus {
  removalGeneration: string;
  requestedAt: string;
  purgeData: boolean;
  targetRevision: number | null;
  totalSnapshotConsumers: number;
  abandonedConsumerCount: number;
  pendingConsumers: PluginRemovalPendingConsumer[];
  pendingAccounts: PluginRemovalPendingAccount[];
  readyToFinalize: boolean;
}

interface RegistryLoadResult {
  source: OperatorConsoleRegistrySource;
  status: OperatorConsoleRegistryStatus;
  index?: PluginRegistryIndex | undefined;
}

interface RuntimeCatalog {
  manifests: PluginManifest[];
  loadedPluginSources: LoadedPluginRecord[];
  pluginSources: LoadedPluginRecord[];
  skipped: Array<{ pluginId: string; reason: string }>;
}

export interface PluginStoreServiceDeps {
  coordinatePluginRemoval?: PluginRemovalCoordinator | undefined;
  fetchImpl?: typeof fetch | undefined;
  now?: (() => number) | undefined;
}

export interface PluginStoreRuntimeContext {
  whatsAppAccountId: string;
  runtimeBindingId: string;
}

export class PluginStoreService {
  readonly updates: PluginUpdates;
  private readonly audit: PrismaAuditLogger;
  private bundledDefinitionsSynced = false;
  private readonly registryReads = new Map<string, {
    expiresAt: number;
    result?: RegistryLoadResult;
    pending?: Promise<RegistryLoadResult> | undefined;
  }>();

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly config: AppConfig,
    private readonly deps: PluginStoreServiceDeps = {}
  ) {
    this.audit = new PrismaAuditLogger(db);
    this.updates = new PluginUpdates(db);
  }

  /** Scope configuration needs local inventory, without registry I/O or executing plugin packages. */
  async getInstalledStore(context: PluginStoreRuntimeContext) {
    const [installations, instances] = await Promise.all([
      this.activeInstallations(),
      this.db.pluginInstance.findMany({
        where: { botProfile: { whatsAppAccountId: context.whatsAppAccountId } },
        orderBy: [{ pluginId: 'asc' }, { botProfileId: 'asc' }]
      }).then((rows) => rows.map(storedInstanceRow))
    ]);
    return {
      generatedAt: new Date().toISOString(),
      plugins: buildPluginRows({
        bundledManifests: BUNDLED_PLUGINS.map((plugin) => plugin.manifest),
        runtimeManifests: [],
        registryIndexes: [],
        installations,
        instances,
        policy: pluginLoadPolicyFromConfig(this.configForContext(context))
      }),
      installations,
      instances
    };
  }

  async getStore(context?: PluginStoreRuntimeContext | undefined): Promise<PluginStoreResponse> {
    // Browsing metadata must not execute or re-hash every installed package.
    // Installation/activation and selected-plugin execution retain their trust checks.
    const [registries, installations, instances, runtimeActivation] = await Promise.all([
      this.loadRegistryIndexes(),
      this.activeInstallations(),
      this.db.pluginInstance.findMany({
        ...(context ? { where: { botProfile: { whatsAppAccountId: context.whatsAppAccountId } } } : {}),
        orderBy: [{ pluginId: 'asc' }, { botProfileId: 'asc' }]
      }).then((rows) => rows.map(storedInstanceRow)),
      this.pluginRuntimeActivationSummary(context)
    ]);
    return {
      generatedAt: new Date().toISOString(),
      coreApiVersion: PLUGIN_CORE_API_VERSION,
      policy: this.policySummary(),
      registries: registries.map((entry) => entry.status),
      plugins: buildPluginRows({
        bundledManifests: BUNDLED_PLUGINS.map((plugin) => plugin.manifest),
        runtimeManifests: [],
        registryIndexes: registries.flatMap((entry) => entry.index ? [entry.index] : []),
        installations,
        instances,
        policy: pluginLoadPolicyFromConfig(this.configForContext(context))
      }),
      installations,
      instances: instances as unknown as Array<Record<string, unknown>>,
      skippedRuntimePlugins: this.unavailableInstalledPlugins(installations, context),
      runtimeActivation
    };
  }

  async getPlugin(pluginId: string, context?: PluginStoreRuntimeContext | undefined) {
    const store = await this.getStore(context);
    const selectedConfig = this.configForContext(context);
    const source = await loadConsolePluginSource(this.db, selectedConfig, pluginId);
    const sources = source ? [source] : [];
    const manager = await this.managerForCatalog({
      manifests: sources.map((entry) => entry.plugin.manifest),
      loadedPluginSources: sources, pluginSources: sources, skipped: []
    }, selectedConfig);
    const row = store.plugins.find((candidate) => candidate.pluginId === pluginId);
    const registryLoads = await this.loadRegistryIndexes();
    const versions = registryVersions(
      registryLoads.flatMap((entry) => entry.index ? [entry.index] : []),
      pluginId
    ).map((entry) => ({
      registryName: entry.registry.registryName,
      version: entry.version.version,
      compatible: entry.compatible,
      coreApiRange: entry.version.coreApiRange,
      source: entry.version.source,
      checksumSha256: entry.version.checksumSha256,
      dependencies: entry.version.dependencies,
      integrations: entry.version.integrations
    }));
    const update = row?.updateAvailable ? versions.find(v => v.version === row.latestCompatibleVersion) : undefined;
    const installation = store.installations.find((candidate) => candidate.pluginId === pluginId);
    const packageManifest = installation ? parsePackageManifest(installation) : undefined;
    const runtimeManifest = source?.plugin.manifest;
    const enabledScopes = store.instances
      .filter((instance) => instance.pluginId === pluginId && instance.enabled === true)
      .map((instance) => instance.profileId);
    return {
      generatedAt: new Date().toISOString(),
      coreApiVersion: PLUGIN_CORE_API_VERSION,
      plugin: row ?? null,
      registryVersions: versions,
      installation: installation ?? null,
      packageManifest: packageManifest ?? null,
      runtimeConfigDefaults: runtimeManifest ? safeConfigDefaults(runtimeManifest) : null,
      enabledScopes,
      dependencyStatus: dependencyStatus(packageManifest?.dependencies ?? row?.dependencies ?? [], store.installations, store.instances),
      integrationStatus: dependencyStatus(packageManifest?.integrations ?? row?.integrations ?? [], store.installations, store.instances),
      ...(update ? {
        updateDependencyStatus: dependencyStatus(update.dependencies, store.installations, store.instances),
        updateIntegrationStatus: dependencyStatus(update.integrations ?? [], store.installations, store.instances)
      } : {}),
      databases: await manager.pluginDatabaseSummaries(pluginId),
      removalStatus: installation?.status === PluginInstallationStatus.REMOVING
        ? await this.removalStatus(installation)
        : null,
      safetyReview: safetyReview(row, installation, packageManifest),
      skippedRuntimePlugins: installation?.status === PluginInstallationStatus.INSTALLED && !source
        ? [{ pluginId, reason: 'The installed plugin could not be verified or loaded.' }]
        : store.skippedRuntimePlugins.filter((entry) => entry.pluginId === pluginId)
    };
  }

  async listRegistrySources(): Promise<OperatorConsoleRegistryStatus[]> {
    return (await this.loadRegistryIndexes()).map((entry) => entry.status);
  }

  async enabledRegistryUrls(): Promise<string[]> {
    const sources = await this.registrySources();
    return sources.filter((source) => source.enabled).map((source) => source.url);
  }

  async addRegistrySource(input: {
    name?: string | undefined;
    url: string;
    trustLabel?: string | undefined;
    enabled?: boolean | undefined;
  }): Promise<OperatorConsoleRegistryStatus> {
    const row = await this.db.pluginRegistrySource.create({
      data: {
        name: input.name?.trim() || null,
        url: input.url.trim(),
        trustLabel: input.trustLabel?.trim() || null,
        enabled: input.enabled ?? true
      }
    });
    await this.auditOperatorConsole('plugin.registry_source.added', { id: row.id, url: row.url, enabled: row.enabled });
    return (await this.checkRegistrySource(row.id)).status;
  }

  async updateRegistrySource(
    id: string,
    input: {
      name?: string | null | undefined;
      url?: string | undefined;
      enabled?: boolean | undefined;
      trustLabel?: string | null | undefined;
    }
  ): Promise<OperatorConsoleRegistryStatus> {
    const source = await this.registrySourceById(id);
    if (source && !source.mutable) {
      throw new Error(`Plugin source ${id} is managed by configuration.`);
    }
    const row = await this.db.pluginRegistrySource.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name?.trim() || null } : {}),
        ...(input.url !== undefined ? { url: input.url.trim() } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.trustLabel !== undefined ? { trustLabel: input.trustLabel?.trim() || null } : {})
      }
    });
    await this.auditOperatorConsole('plugin.registry_source.updated', { id: row.id, url: row.url, enabled: row.enabled });
    return (await this.checkRegistrySource(row.id)).status;
  }

  async deleteRegistrySource(id: string): Promise<{ ok: true; id: string }> {
    const source = await this.registrySourceById(id);
    if (source && !source.mutable) {
      throw new Error(`Plugin source ${id} is managed by configuration.`);
    }
    const row = await this.db.pluginRegistrySource.delete({ where: { id } });
    await this.auditOperatorConsole('plugin.registry_source.deleted', { id: row.id, url: row.url });
    return { ok: true, id };
  }

  async checkRegistrySource(id: string): Promise<RegistryLoadResult> {
    const source = await this.registrySourceById(id);
    if (!source) {
      throw new Error(`Unknown plugin source: ${id}`);
    }
    return this.loadRegistryIndexForSource(source, true);
  }

  async install(pluginId: string, actorIdentityId: string, version?: string | undefined) {
    const manager = await this.createPluginManager();
    await this.syncBundledDefinitions(manager);
    const bundledInstallation = await this.bundledInstallation(pluginId, version);
    if (bundledInstallation) {
      const result = {
        pluginId: bundledInstallation.pluginId,
        version: bundledInstallation.version,
        status: bundledInstallation.status,
        trustLevel: bundledInstallation.trustLevel,
        sourceKind: bundledInstallation.sourceKind
      };
      await this.auditOperatorConsole('plugin.install.noop_bundled', { pluginId, version, result }, undefined, actorIdentityId);
      return result;
    }
    const result = await manager.install(pluginId, version, actorIdentityId);
    await this.auditOperatorConsole('plugin.installed', { pluginId, version, result }, undefined, actorIdentityId);
    return result;
  }

  async update(pluginId: string, actorIdentityId: string, version?: string | undefined, source: 'operator-console' | 'operator-console-machine' = 'operator-console') {
    return withPluginUpdateLock(this.db, async assertHeld => {
      const manager = await this.createPluginManager();
      const result = await manager.update(pluginId, version, actorIdentityId, assertHeld);
      await this.auditOperatorConsole('plugin.updated', { pluginId, version, result }, undefined, actorIdentityId, source);
      return result;
    });
  }

  private async updateCandidates() {
    const store = await this.getStore();
    if (store.registries.some(r => r.enabled) && !store.registries.some(r => r.enabled && r.ok)) {
      throw new Error('Neither WAAPS nor another enabled plugin source could be reached. Check Sources and retry.');
    }
    return store.plugins;
  }

  previewUpdates() {
    return this.updates.preview(() => this.updateCandidates());
  }

  async updateAll(mode: PluginUpdateResult['mode'], actorIdentityId: string, started?: () => void,
    expected?: ReviewedPluginUpdate[]): Promise<PluginUpdateResult> {
    let manager: PluginManager | undefined;
    return this.updates.run(mode, () => this.updateCandidates(), async (pluginId, version, check) => {
      // A trailing grace period coalesces successive inventory revisions, even if the batch exits early.
      manager ??= await this.createPluginManager(undefined, 30_000);
      const result = await manager.update(pluginId, version, actorIdentityId, check);
      await this.auditOperatorConsole('plugin.updated', { pluginId, version, mode, result }, undefined, actorIdentityId,
        mode === 'automatic' ? 'operator-console-machine' : 'operator-console');
    }, started, expected);
  }

  async remove(pluginId: string, actorIdentityId: string, force?: boolean | undefined, purgeData?: boolean | undefined) {
    const manager = await this.createPluginManager();
    const result = await manager.remove(pluginId, { force, purgeData, actorIdentityId });
    if (result.kind === 'removed') {
      await this.auditOperatorConsole(
        'plugin.removed',
        { pluginId, force: force ?? false, purgeData: purgeData ?? false, result },
        undefined,
        actorIdentityId
      );
    }
    return result;
  }

  async abandonRemovalConsumer(
    pluginId: string,
    actorIdentityId: string,
    consumerKey: string,
    processInstanceId: string
  ) {
    return this.abandonRemovalConsumers(pluginId, actorIdentityId, [{ consumerKey, processInstanceId }]);
  }

  async abandonRemovalConsumers(
    pluginId: string,
    actorIdentityId: string,
    consumers: Array<{ consumerKey: string; processInstanceId: string }>
  ) {
    const manager = await this.createPluginManager();
    return manager.abandonRemovalConsumers(pluginId, {
      consumers,
      actorIdentityId
    });
  }

  private async removalStatus(installation: PluginInstallation): Promise<OperatorConsolePluginRemovalStatus> {
    const state = pluginRemovalStateSchema.parse(installation.removalStateJson);
    let pendingConsumers: PluginRemovalPendingConsumer[];
    let pendingAccounts: PluginRemovalPendingAccount[];
    if (!state.target) {
      pendingConsumers = state.consumers.map((consumer) => ({
        consumerKey: consumer.consumerKey,
        expectedProcessInstanceId: consumer.processInstanceId,
        observedProcessInstanceId: consumer.processInstanceId,
        detail: 'The removal runtime revision has not been persisted.'
      }));
      pendingAccounts = [];
    } else {
      const coordinator = this.deps.coordinatePluginRemoval ?? createDurablePluginRemovalCoordinator(this.db);
      const quiescence = await coordinator({ pluginInstallationId: installation.id, state });
      pendingConsumers = quiescence.kind === 'pending' ? quiescence.consumers : [];
      pendingAccounts = quiescence.kind === 'pending' ? quiescence.accounts : [];
    }
    return {
      removalGeneration: state.generation,
      requestedAt: state.requestedAt,
      purgeData: state.purgeData,
      targetRevision: state.target?.revision ?? null,
      totalSnapshotConsumers: state.consumers.length,
      abandonedConsumerCount: state.abandonedConsumers.length,
      pendingConsumers,
      pendingAccounts,
      readyToFinalize: Boolean(state.target) && pendingConsumers.length === 0 && pendingAccounts.length === 0
    };
  }

  async verify(pluginId: string, actorIdentityId: string) {
    const manager = await this.createPluginManager();
    const result = await manager.verify(pluginId, actorIdentityId);
    if (result.kind === 'verified') {
      await this.auditOperatorConsole('plugin.verified', { pluginId, result }, undefined, actorIdentityId);
    }
    return result;
  }

  async trust(pluginId: string, actorIdentityId: string, trustLevel: Exclude<PluginTrustLevel, 'OFFICIAL'>) {
    const manager = await this.createPluginManager();
    const result = await manager.trust(pluginId, trustLevel, actorIdentityId);
    if (result.kind === 'updated') {
      await this.auditOperatorConsole('plugin.trust.updated', { pluginId, trustLevel, result }, undefined, actorIdentityId);
    }
    return result;
  }

  async sideload(input: {
    sourceKind: string;
    sourceUri: string;
    trustLevel?: Exclude<PluginTrustLevel, 'OFFICIAL'> | undefined;
  }, actorIdentityId: string) {
    if (input.sourceKind === 'directory' && !this.config.PLUGIN_ALLOW_LOCAL_DEV) {
      throw new Error('Directory sideloading requires PLUGIN_ALLOW_LOCAL_DEV=true.');
    }
    const manager = await this.createPluginManager();
    const result = await manager.installSource(input.sourceKind, input.sourceUri, input.trustLevel ?? 'UNSAFE', actorIdentityId);
    await this.auditOperatorConsole('plugin.sideloaded', {
      sourceKind: input.sourceKind,
      sourceUri: input.sourceUri,
      trustLevel: input.trustLevel ?? 'UNSAFE',
      result
    }, undefined, actorIdentityId);
    return result;
  }

  async enable(pluginId: string, profileId: string, context: PluginStoreRuntimeContext) {
    const manager = await this.createPluginManager(context);
    await manager.setEnabled(pluginId, profileId, true);
    await this.auditOperatorConsole('plugin.enabled', { pluginId, profileId }, profileId);
    return { ok: true, pluginId, profileId, enabled: true };
  }

  async disable(pluginId: string, profileId: string, context: PluginStoreRuntimeContext) {
    const manager = await this.createPluginManager(context);
    await manager.setEnabled(pluginId, profileId, false);
    await this.auditOperatorConsole('plugin.disabled', { pluginId, profileId }, profileId);
    return { ok: true, pluginId, profileId, enabled: false };
  }

  async configure(pluginId: string, profileId: string, config: unknown, context: PluginStoreRuntimeContext,
    actorIdentityId?: string, source: 'operator-console' | 'operator-console-machine' = 'operator-console') {
    const manager = await this.createPluginManager(context);
    await manager.configure(pluginId, profileId, config);
    await this.auditOperatorConsole('plugin.config.updated', { pluginId, profileId, updatedKeys: Object.keys(asRecord(config)) }, profileId, actorIdentityId, source);
    return { ok: true, pluginId, profileId };
  }

  async createPluginManager(context?: PluginStoreRuntimeContext | undefined, activationGraceMs?: number): Promise<PluginManager> {
    await this.migrateOfficialPluginIds(context);
    const selectedConfig = this.configForContext(context);
    const runtime = await this.loadRuntimeCatalog(context, selectedConfig);
    return this.managerForCatalog(runtime, selectedConfig, activationGraceMs);
  }

  private async managerForCatalog(runtime: RuntimeCatalog, selectedConfig: AppConfig, activationGraceMs?: number): Promise<PluginManager> {
    return new PluginManager(
      this.db,
      runtime.manifests,
      this.audit,
      {
        ...pluginManagerOptionsFromConfig(selectedConfig),
        crewDataHome: await crewPluginDataHome(this.db, {runtimeBindingId: selectedConfig.RUNTIME_BINDING_ID, pluginDatabaseDir: selectedConfig.PLUGIN_DATABASE_DIR}),
        registryIndexPaths: await this.enabledRegistryUrls(),
        runtimePluginSources: runtime.pluginSources,
        coordinatePluginRemoval: this.deps.coordinatePluginRemoval
          ?? createDurablePluginRemovalCoordinator(this.db),
        requestRuntimeActivation: createPluginRuntimeActivationRequester({ db: this.db, graceMs: activationGraceMs })
      }
    );
  }

  async consolePlugin(pluginId: string, context: PluginStoreRuntimeContext): Promise<{ source: LoadedPluginRecord; manager: PluginManager } | undefined> {
    await this.migrateOfficialPluginIds(context);
    const selectedConfig = this.configForContext(context);
    const source = await loadConsolePluginSource(this.db, selectedConfig, pluginId);
    if (!source) return undefined;
    const runtime: RuntimeCatalog = {
      manifests: [source.plugin.manifest], loadedPluginSources: [source], pluginSources: [source], skipped: []
    };
    return { source, manager: await this.managerForCatalog(runtime, selectedConfig) };
  }

  private async pluginRuntimeActivationSummary(
    context?: PluginStoreRuntimeContext | undefined
  ): Promise<OperatorConsolePluginRuntimeActivationSummary> {
    const activationService = new PluginRuntimeRevisionService(this.db);
    const [desired, activations] = await Promise.all([
      activationService.current(),
      activationService.listActivations()
    ]);
    const freshnessCutoff = (this.deps.now?.() ?? Date.now()) - PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS;
    const runningRows = activations.filter(row => row.stoppedAt === null && row.heartbeatAt.getTime() >= freshnessCutoff);
    const liveReload = runningRows.length > 0 && runningRows.every(row => row.processInstanceId.startsWith('worker-'));
    const selected = activations.filter(row => !context || row.runtimeBindingId === context.runtimeBindingId);
    const keys = selected.filter(row => row.processInstanceId.startsWith('worker-')).map(row => workerInventoryKey(row.consumerKey));
    const snapshots = keys.length ? await this.db.botSetting.findMany({ where: { key: { in: keys } } }) : [];
    const consumers = selected.map((activation): OperatorConsolePluginRuntimeActivationConsumer => {
      const inventory = snapshots.find(row => row.key === workerInventoryKey(activation.consumerKey))?.valueJson;
      const versions = inventory && typeof inventory === 'object' && !Array.isArray(inventory) &&
        inventory.generation === activation.processInstanceId ? inventory.versions as Record<string, string> : undefined;
      // A runtime the lifecycle broker stopped keeps its last row (often ACTIVE, no stoppedAt).
      // It loads the desired revision when it next starts, so it is not waiting on this activation.
      const running = activation.stoppedAt === null && activation.heartbeatAt.getTime() >= freshnessCutoff;
      const pending = running && Boolean(desired) && (
        activation.state !== 'ACTIVE' ||
        activation.loadedRevision !== desired?.revision ||
        activation.targetRevision !== desired?.revision
      );
      return {
        consumerKey: activation.consumerKey,
        consumerKind: activation.consumerKind,
        label: pluginRuntimeConsumerLabel(activation),
        liveReload,
        ...(versions ? { versions } : {}),
        runtimeBindingId: activation.runtimeBindingId,
        whatsAppAccountId: activation.whatsAppAccountId,
        state: activation.state,
        loadedRevision: activation.loadedRevision,
        targetRevision: activation.targetRevision,
        lastError: activation.lastError,
        running,
        heartbeatAt: activation.heartbeatAt.toISOString(),
        pending
      };
    });
    return {
      desiredRevision: desired?.revision ?? null,
      reason: desired?.reason ?? null,
      requestedAt: desired?.requestedAt.toISOString() ?? null,
      activateAfter: desired?.activateAfter.toISOString() ?? null,
      pending: consumers.some((consumer) => consumer.pending),
      failed: consumers.some(consumer => consumer.state === 'FAILED' || (consumer.pending && Boolean(consumer.lastError))),
      consumers
    };
  }

  private async syncBundledDefinitions(manager?: PluginManager | undefined): Promise<void> {
    if (this.bundledDefinitionsSynced) {
      return;
    }
    const pluginManager = manager ?? await this.createPluginManager();
    await pluginManager.syncDefinitions();
    this.bundledDefinitionsSynced = true;
  }

  private async migrateOfficialPluginIds(context?: PluginStoreRuntimeContext | undefined): Promise<void> {
    const config = this.configForContext(context);
    await migrateOfficialPluginIds(this.db, {
      pluginDatabaseDir: config.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
    });
  }

  private async bundledInstallation(pluginId: string, version?: string | undefined): Promise<PluginInstallation | undefined> {
    const installation = await this.db.pluginInstallation.findFirst({
      where: {
        pluginId,
        status: PluginInstallationStatus.INSTALLED,
        sourceKind: 'BUNDLED',
        ...(version ? { version } : {})
      }
    });
    return installation ?? undefined;
  }

  private async registrySources(): Promise<OperatorConsoleRegistrySource[]> {
    const dbSources = await this.importEnvRegistrySources(await this.db.pluginRegistrySource.findMany({
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }]
    }));
    const sources = dbSources.map(dbRegistrySourceToConsole);
    const official = this.officialRegistrySource(sources);
    return official ? [official, ...sources.filter((source) => source.url !== official.url)] : sources;
  }

  private officialRegistrySource(existing: OperatorConsoleRegistrySource[]): OperatorConsoleRegistrySource | undefined {
    const url = this.config.WAAPS_INDEX_URL.trim();
    if (!url || this.config.WAAPS_DISABLED || existing.some((source) => source.url === url)) {
      return undefined;
    }
    return {
      id: 'official',
      type: 'official',
      name: storeName,
      url,
      enabled: true,
      mutable: false,
      trustLabel: 'official',
      lastCheckedAt: null,
      lastStatus: null,
      lastError: null
    };
  }

  private async importEnvRegistrySources(existing: PluginRegistrySource[]): Promise<PluginRegistrySource[]> {
    const rows = [...existing];
    const existingUrls = new Set(rows.map((source) => source.url));
    const seenBootstrapUrls = new Set<string>();
    for (const [index, rawUrl] of this.config.PLUGIN_SOURCE_INDEX_PATHS.entries()) {
      const url = rawUrl.trim();
      if (!url || existingUrls.has(url) || seenBootstrapUrls.has(url)) {
        continue;
      }
      seenBootstrapUrls.add(url);
      const row = await this.db.pluginRegistrySource.create({
        data: {
          name: `Plugin source ${index + 1}`,
          url,
          trustLabel: 'environment',
          enabled: true
        }
      });
      rows.push(row);
      existingUrls.add(url);
    }
    return rows;
  }

  private async registrySourceById(id: string): Promise<OperatorConsoleRegistrySource | undefined> {
    return (await this.registrySources()).find((source) => source.id === id);
  }

  private async loadRegistryIndexes(): Promise<RegistryLoadResult[]> {
    const sources = await this.registrySources();
    const keys = new Set(sources.map((source) => this.registryReadKey(source)));
    for (const key of this.registryReads.keys()) {
      if (!keys.has(key)) this.registryReads.delete(key);
    }
    const results: RegistryLoadResult[] = [];
    for (const source of sources) {
      results.push(await this.loadRegistryIndexForSource(source, false));
    }
    return results;
  }

  private async loadRegistryIndexForSource(source: OperatorConsoleRegistrySource, force: boolean): Promise<RegistryLoadResult> {
    if (!source.enabled && !force) {
      return {
        source,
        status: {
          ...source,
          ok: false,
          pluginCount: 0,
          lastStatus: 'disabled',
          lastError: source.lastError ?? null
        }
      };
    }
    const key = this.registryReadKey(source);
    const now = this.deps.now?.() ?? Date.now();
    let cached = this.registryReads.get(key);
    if (!cached) {
      cached = { expiresAt: 0 };
      this.registryReads.set(key, cached);
    }
    if (!force && cached.result && cached.expiresAt > now) return cached.result;
    let pending = cached.pending;
    if (!pending) {
      const entry = cached;
      pending = this.readRegistryIndexForSource(source).then((result) => {
        // Retain last-known metadata during a registry outage, while reporting its error.
        entry.result = !result.index && entry.result?.index
          ? { ...result, index: entry.result.index } : result;
        entry.expiresAt = (this.deps.now?.() ?? Date.now())
          + (result.status.ok ? CONSOLE_REGISTRY_CACHE_TTL_MS : CONSOLE_REGISTRY_FAILURE_TTL_MS);
        return entry.result;
      }).finally(() => { entry.pending = undefined; });
      entry.pending = pending;
    }
    if (!force && cached.result) {
      void pending.catch(() => undefined);
      return cached.result;
    }
    return pending;
  }

  private registryReadKey(source: OperatorConsoleRegistrySource): string {
    return JSON.stringify([source.id, source.url, source.enabled, source.mutable, source.name, source.trustLabel]);
  }

  private async readRegistryIndexForSource(source: OperatorConsoleRegistrySource): Promise<RegistryLoadResult> {
    const checkedAt = new Date(this.deps.now?.() ?? Date.now());
    try {
      const skipped: string[] = [];
      const index = await loadPluginRegistryIndex(source.url, {
        fetchImpl: (input, init) => (this.deps.fetchImpl ?? fetch)(input, {
          ...init, signal: AbortSignal.timeout(CONSOLE_REGISTRY_TIMEOUT_MS)
        }),
        onSkipped: (entry) => skipped.push(`${entry.pluginId}${entry.version ? `@${entry.version}` : ''} (${entry.reason})`)
      });
      // The store still works; the note says which entries this host could not read (usually: made for a newer core).
      const note = skipped.length ? `Skipped ${skipped.length} entr${skipped.length === 1 ? 'y' : 'ies'} this host cannot read: ${skipped.join('; ')}`.slice(0, 1000) : null;
      const status: OperatorConsoleRegistryStatus = {
        ...source,
        ok: true,
        pluginCount: index.plugins.length,
        registryName: index.registryName,
        lastCheckedAt: checkedAt.toISOString(),
        lastStatus: 'ok',
        lastError: note
      };
      await this.persistRegistryStatus(source, checkedAt, 'ok', note);
      return { source, status, index };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status: OperatorConsoleRegistryStatus = {
        ...source,
        ok: false,
        pluginCount: 0,
        lastCheckedAt: checkedAt.toISOString(),
        lastStatus: 'error',
        lastError: message
      };
      await this.persistRegistryStatus(source, checkedAt, 'error', message);
      return { source, status };
    }
  }

  private async persistRegistryStatus(
    source: OperatorConsoleRegistrySource,
    checkedAt: Date,
    status: string,
    error: string | null
  ): Promise<void> {
    if (!source.mutable) {
      return;
    }
    await this.db.pluginRegistrySource.update({
      where: { id: source.id },
      data: {
        lastCheckedAt: checkedAt,
        lastStatus: status,
        lastError: error
      }
    });
  }

  private async activeInstallations(): Promise<PluginInstallation[]> {
    return this.db.pluginInstallation.findMany({
      where: {
        status: { in: [PluginInstallationStatus.INSTALLED, PluginInstallationStatus.REMOVING] }
      },
      orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
    });
  }

  private unavailableInstalledPlugins(installations: PluginInstallation[], context?: PluginStoreRuntimeContext) {
    const policy = pluginLoadPolicyFromConfig(this.configForContext(context));
    const seen = new Set<string>();
    return installations.flatMap((installation) => {
      if (seen.has(installation.pluginId)) return [];
      seen.add(installation.pluginId);
      if (installation.status !== PluginInstallationStatus.INSTALLED) return [];
      const manifest = parsePackageManifest(installation);
      const reason = !manifest ? 'Installed plugin package metadata is invalid.'
        : !installationCompatible(installation, manifest) ? 'Installed plugin is incompatible with this core API.'
        : !isTrustLevelLoadable(installation.trustLevel, policy) ? 'Installed plugin is disabled by its trust policy.'
        : null;
      return reason ? [{ pluginId: installation.pluginId, reason }] : [];
    });
  }

  private async loadRuntimeCatalog(
    context?: PluginStoreRuntimeContext | undefined,
    selectedConfig: AppConfig = this.configForContext(context)
  ): Promise<RuntimeCatalog> {

    const loader = new PluginRuntimeLoader({
      db: this.db,
      bundledPlugins: BUNDLED_PLUGIN_SOURCES,
      policy: pluginLoadPolicyFromConfig(selectedConfig)
    });
    const runtime = await loader.loadPlugins();
    const removingInstallations = await this.db.pluginInstallation.findMany({
      where: { status: PluginInstallationStatus.REMOVING },
      orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
    });
    const removingSources = (
      await Promise.all(removingInstallations.map((installation) => loader.loadInstallation(installation)))
    ).filter((source): source is LoadedPluginRecord => Boolean(source));
    const lifecycleSources = new Map(
      [
        ...BUNDLED_PLUGIN_SOURCES,
        ...removingSources,
        ...runtime.pluginRecords
      ].map((source) => [source.plugin.manifest.pluginId, source])
    );
    return {
      manifests: runtime.plugins.map((plugin) => plugin.manifest),
      loadedPluginSources: runtime.pluginRecords,
      pluginSources: [...lifecycleSources.values()],
      skipped: runtime.skipped
    };
  }

  private policySummary(): PluginStoreResponse['policy'] {
    return {
      allowSideload: true,
      allowLocalDev: this.config.PLUGIN_ALLOW_LOCAL_DEV,
      allowUnverifiedLoad: true,
    };
  }

  private configForContext(context?: PluginStoreRuntimeContext | undefined): AppConfig {
    if (!context) {
      return this.config;
    }
    return {
      ...this.config,
      WHATSAPP_ACCOUNT_ID: context.whatsAppAccountId,
      RUNTIME_BINDING_ID: context.runtimeBindingId
    };
  }

  private async auditOperatorConsole(
    action: string,
    targetJson: Record<string, unknown>,
    profileId?: string | undefined,
    actorIdentityId?: string | undefined,
    source: 'operator-console' | 'operator-console-machine' = 'operator-console'
  ): Promise<void> {
    await this.audit.record({
      ...(actorIdentityId ? { actorIdentityId } : {}),
      action,
      targetJson,
      metadataJson: { source, ...(profileId ? { profileId } : {}) }
    });
  }
}

function buildPluginRows(input: {
  bundledManifests: PluginManifest[];
  runtimeManifests: PluginManifest[];
  registryIndexes: PluginRegistryIndex[];
  installations: PluginInstallation[];
  instances: Array<{ pluginId: string; enabled: boolean }>;
  policy: ReturnType<typeof pluginLoadPolicyFromConfig>;
}): StorePluginRow[] {
  const bundledById = new Map(input.bundledManifests.map((manifest) => [manifest.pluginId, manifest]));
  const runtimeById = new Map(input.runtimeManifests.map((manifest) => [manifest.pluginId, manifest]));
  const installedById = new Map<string, PluginInstallation>();
  for (const installation of input.installations) {
    if (!installedById.has(installation.pluginId)) {
      installedById.set(installation.pluginId, installation);
    }
  }
  const registrySelections = registryVersions(input.registryIndexes);
  const registryById = groupBy(registrySelections, (entry) => entry.plugin.pluginId);
  const pluginIds = new Set([
    ...bundledById.keys(),
    ...runtimeById.keys(),
    ...installedById.keys(),
    ...registryById.keys()
  ]);
  return [...pluginIds].sort().map((pluginId) => {
    const bundled = bundledById.get(pluginId);
    const runtime = runtimeById.get(pluginId);
    const installed = installedById.get(pluginId);
    const packageManifest = installed ? parsePackageManifest(installed) : undefined;
    const selections = registryById.get(pluginId) ?? [];
    const latest = newestVersionSelection(selections);
    const latestCompatible = newestVersionSelection(selections.filter((entry) => entry.compatible));
    const selectedRegistry = latestCompatible ?? latest;
    const manifestSummary = manifestSummaryFor({
      bundled,
      runtime,
      installed,
      packageManifest,
      registryPlugin: selectedRegistry?.plugin,
      registryVersion: selectedRegistry?.version
    });
    const sourceSummary = summarizeSources({
      bundled: Boolean(bundled),
      installed: Boolean(installed),
      registry: selections.length > 0
    });
    const enabledScopeCount = input.instances.filter((instance) => instance.pluginId === pluginId && instance.enabled).length;
    const compatible = installed
      ? installationCompatible(installed, packageManifest)
      : latestCompatible !== undefined || (bundled ? satisfiesSemverRange(PLUGIN_CORE_API_VERSION, bundled.coreApiRange) : false);
    const updateAvailable = Boolean(
      installed?.status === PluginInstallationStatus.INSTALLED &&
      latestCompatible &&
      latestCompatible.version.integrations !== undefined &&
      compareSemver(latestCompatible.version.version, installed.version) > 0
    );
    const removal = installed?.status === PluginInstallationStatus.REMOVING
      ? pluginRemovalStateSchema.parse(installed.removalStateJson)
      : undefined;
    const identity = declaredIdentityFor({ pluginId, packageManifest, manifest: runtime ?? bundled, registryPlugin: selectedRegistry?.plugin });
    return {
      pluginId,
      name: identity.name,
      supersededBy: selectedRegistry?.plugin.supersededBy,
      replacementName: selectedRegistry?.plugin.supersededBy
        ? registryById.get(selectedRegistry.plugin.supersededBy)?.[0]?.plugin.name ?? selectedRegistry.plugin.supersededBy
        : undefined,
      description: manifestSummary.description,
      author: identity.author,
      category: selectedRegistry?.plugin.category,
      tags: selectedRegistry?.plugin.tags,
      iconUrl: consoleHttpUrl(selectedRegistry?.plugin.iconUrl),
      screenshots: selectedRegistry?.plugin.screenshots?.map(consoleHttpUrl).filter((url):url is string => Boolean(url)),
      homepageUrl: consoleHttpUrl(selectedRegistry?.plugin.homepageUrl),
      docsUrl: consoleHttpUrl(selectedRegistry?.plugin.docsUrl),
      changelogUrl: consoleHttpUrl(selectedRegistry?.plugin.changelogUrl),
      supportUrl: consoleHttpUrl(selectedRegistry?.plugin.supportUrl),
      sourceSummary,
      registryNames: unique(selections.map((entry) => entry.registry.registryName)),
      latestVersion: latest?.version.version ?? bundled?.version ?? packageManifest?.version ?? installed?.version,
      latestCompatibleVersion: latestCompatible?.version.version ?? (bundled ? bundled.version : undefined),
      compatible,
      coreApiRange: selectedRegistry?.version.coreApiRange ?? packageManifest?.coreApiRange ?? bundled?.coreApiRange,
      installed: Boolean(installed),
      installationStatus: installed?.status,
      removalPending: Boolean(removal),
      removalPurgeData: removal?.purgeData,
      installedVersion: installed?.version,
      installedTrustLevel: installed?.trustLevel,
      installedSourceKind: installed?.sourceKind,
      installedAt: installed?.installedAt,
      lastVerifiedAt: installed?.lastVerifiedAt,
      updateAvailable,
      enabledScopeCount,
      hasChecksum: Boolean(selectedRegistry?.version.checksumSha256 ?? installed?.checksumSha256 ?? bundled?.package?.checksumSha256),
      trust: installed?.trustLevel ?? registryTrustToConsole(selectedRegistry?.plugin.trust) ?? (bundled ? 'OFFICIAL' : 'UNSAFE'),
      commands: manifestSummary.commands,
      eventSubscriptions: manifestSummary.eventSubscriptions,
      requiredPermissions: manifestSummary.requiredPermissions,
      requiredBotCapabilities: manifestSummary.requiredBotCapabilities,
      dangerousActions: manifestSummary.dangerousActions,
      backgroundJobs: manifestSummary.backgroundJobs,
      cancellation: manifestSummary.cancellation,
      dependencies: manifestSummary.dependencies,
      integrations: manifestSummary.integrations,
      operatorConsole: packageManifest?.operatorConsole ?? selectedRegistry?.version.operatorConsole,
      ...(installBlockedReason({
        installed,
        bundled,
        latest,
        latestCompatible,
        packageManifest,
        policy: input.policy
      }) ? {
        installBlockedReason: installBlockedReason({
          installed,
          bundled,
          latest,
          latestCompatible,
          packageManifest,
          policy: input.policy
        })
      } : {})
    };
  });
}

function manifestSummaryFor(input: {
  bundled?: PluginManifest | undefined;
  runtime?: PluginManifest | undefined;
  installed?: PluginInstallation | undefined;
  packageManifest?: PluginPackageManifest | undefined;
  registryPlugin?: RegistryPluginEntry | undefined;
  registryVersion?: RegistryPluginVersion | undefined;
}) {
  const manifest = input.runtime ?? input.bundled;
  const packageManifest = input.packageManifest;
  const registryVersion = input.registryVersion;
  return {
    description: packageManifest?.description ?? input.registryPlugin?.description ?? (manifest ? manifest.defaultMessages[manifest.descriptionKey] ?? manifest.descriptionKey : ''),
    commands: packageManifest?.commands ?? manifest?.commands ?? registryManifestArray(registryVersion, 'commands'),
    eventSubscriptions: packageManifest?.eventSubscriptions ?? manifest?.eventSubscriptions ?? registryManifestArray(registryVersion, 'eventSubscriptions'),
    requiredPermissions: packageManifest?.requiredPermissions ?? manifest?.requiredPermissions ?? registryManifestArray(registryVersion, 'requiredPermissions'),
    requiredBotCapabilities: packageManifest?.requiredBotCapabilities ?? manifest?.requiredBotCapabilities ?? registryManifestArray(registryVersion, 'requiredBotCapabilities'),
    dangerousActions: packageManifest?.dangerousActions ?? manifest?.dangerousActions ?? registryManifestArray(registryVersion, 'dangerousActions'),
    backgroundJobs: packageManifest?.backgroundJobs ?? manifest?.backgroundJobs ?? registryManifestArray(registryVersion, 'backgroundJobs'),
    cancellation: packageManifest?.cancellation ?? manifest?.cancellation ?? registryVersion?.cancellation,
    dependencies: packageManifest?.dependencies ?? manifest?.dependencies ??
      (input.installed ? dependenciesFromInstallation(input.installed) : registryVersion?.dependencies ?? []),
    integrations: input.installed || manifest
      ? packageManifest?.integrations ?? manifest?.integrations ?? []
      : registryVersion?.integrations ?? []
  };
}

/**
 * A plugin's title and author come only from its own declaration: the installed
 * package's wa-plugin.json, the bundled or loaded manifest, or, for a plugin that
 * isn't installed, the registry's copy of what its package declares. Both fields
 * always come from the same declaration; nothing is borrowed from another source.
 */
function declaredIdentityFor(input: {
  pluginId: string;
  packageManifest?: PluginPackageManifest | undefined;
  manifest?: PluginManifest | undefined;
  registryPlugin?: RegistryPluginEntry | undefined;
}): { name: string; author?: PluginAuthor | undefined } {
  if (input.packageManifest) return { name: input.packageManifest.name, author: input.packageManifest.author };
  if (input.manifest?.name) return { name: input.manifest.name, author: input.manifest.author };
  if (input.registryPlugin) return { name: input.registryPlugin.name, author: input.registryPlugin.author };
  // Unreadable installation metadata: there is no declaration to show.
  return { name: input.pluginId };
}

function registryManifestArray(version: RegistryPluginVersion | undefined, key: string): string[] {
  const value = version ? (version as unknown as Record<string, unknown>)[key] : undefined;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function summarizeSources(input: { bundled: boolean; installed: boolean; registry: boolean }): SourceSummary {
  const sources = [
    input.bundled ? 'bundled' : undefined,
    input.registry ? 'registry' : undefined,
    input.installed && !input.bundled ? 'installed-only' : undefined
  ].filter(Boolean);
  return sources.length > 1 ? 'mixed' : (sources[0] as SourceSummary | undefined) ?? 'installed-only';
}

function installBlockedReason(input: {
  installed?: PluginInstallation | undefined;
  bundled?: PluginManifest | undefined;
  latest?: RegistryVersionSelection | undefined;
  latestCompatible?: RegistryVersionSelection | undefined;
  packageManifest?: PluginPackageManifest | undefined;
  policy: ReturnType<typeof pluginLoadPolicyFromConfig>;
}): string | undefined {
  if (input.latest && !input.latestCompatible) {
    return `Requires core API ${input.latest.version.coreApiRange}; current core API is ${PLUGIN_CORE_API_VERSION}.`;
  }
  if (!input.installed && !input.bundled && !input.latestCompatible) {
    return 'No plugin source offers a compatible version.';
  }
  if (!input.installed && !input.bundled && input.latestCompatible?.version.integrations === undefined) {
    return 'This release needs an updated package that declares its plugin relationships.';
  }
  if (input.installed && input.packageManifest && !satisfiesSemverRange(PLUGIN_CORE_API_VERSION, input.packageManifest.coreApiRange)) {
    return `Installed package requires core API ${input.packageManifest.coreApiRange}; current core API is ${PLUGIN_CORE_API_VERSION}.`;
  }
  return undefined;
}

function newestVersionSelection(selections: RegistryVersionSelection[]): RegistryVersionSelection | undefined {
  return [...selections].sort((left, right) => compareSemver(right.version.version, left.version.version))[0];
}

function parsePackageManifest(installation: PluginInstallation): PluginPackageManifest | undefined {
  const parsed = pluginPackageManifestSchema.safeParse(installation.packageManifestJson);
  return parsed.success ? parsed.data : undefined;
}

function installationCompatible(installation: PluginInstallation, packageManifest: PluginPackageManifest | undefined): boolean {
  if (packageManifest) {
    return satisfiesSemverRange(PLUGIN_CORE_API_VERSION, packageManifest.coreApiRange);
  }
  const compatibility = asRecord(installation.compatibilityJson);
  return compatibility.compatible === true || typeof compatibility.coreApiRange !== 'string' || satisfiesSemverRange(PLUGIN_CORE_API_VERSION, compatibility.coreApiRange);
}

function safeConfigDefaults(manifest: PluginManifest): Record<string, unknown> | null {
  try {
    return manifest.configSchema.parse({});
  } catch {
    return null;
  }
}

function dependencyStatus<T extends PluginDependency | PluginIntegration>(
  dependencies: T[],
  installations: PluginInstallation[],
  instances: Array<Record<string, unknown>>
) {
  return dependencies.map((dependency) => {
    const pluginId = dependency.pluginId;
    const versionRange = dependency.versionRange;
    const installed = installations.find((installation) => installation.pluginId === pluginId);
    return {
      ...dependency,
      optional: 'optional' in dependency && dependency.optional === true,
      installed: Boolean(installed?.status === PluginInstallationStatus.INSTALLED && satisfiesSemverRange(installed.version, versionRange)),
      removing: installed?.status === PluginInstallationStatus.REMOVING,
      installedVersion: installed?.version,
      enabledScopes: instances
        .filter((instance) => instance.pluginId === pluginId && instance.enabled === true)
        .map((instance) => instance.profileId)
    };
  });
}

function safetyReview(
  row: StorePluginRow | undefined,
  installation: PluginInstallation | undefined,
  packageManifest: PluginPackageManifest | undefined
) {
  return {
    dangerousActions: row?.dangerousActions ?? packageManifest?.dangerousActions ?? [],
    requiredPermissions: row?.requiredPermissions ?? packageManifest?.requiredPermissions ?? [],
    requiredBotCapabilities: row?.requiredBotCapabilities ?? packageManifest?.requiredBotCapabilities ?? [],
    trustLevel: installation?.trustLevel ?? row?.trust ?? 'UNSAFE',
    hasChecksum: row?.hasChecksum ?? Boolean(installation?.checksumSha256),
    note: 'Metadata from WAAPS and other plugin sources is advisory. Package manifests, SHA-256 checksums, compatibility, and local loading policy are checked before loading.'
  };
}

function dbRegistrySourceToConsole(row: PluginRegistrySource): OperatorConsoleRegistrySource {
  return {
    id: row.id,
    type: row.trustLabel === 'environment' ? 'bootstrap' : 'custom',
    name: row.name,
    url: row.url,
    enabled: row.enabled,
    mutable: true,
    trustLabel: row.trustLabel,
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    lastStatus: row.lastStatus,
    lastError: row.lastError
  };
}

function registryTrustToConsole(trust: string | undefined): string | undefined {
  switch (trust) {
    case 'official':
      return 'OFFICIAL';
    case 'verified':
      return 'VERIFIED';
    case 'local-dev':
      return 'LOCAL_DEV';
    case 'unsafe':
      return 'UNSAFE';
    default:
      return undefined;
  }
}

function pluginRuntimeConsumerLabel(activation: PluginRuntimeActivation): string {
  const binding = activation.runtimeBindingId?.trim();
  const account = activation.whatsAppAccountId?.trim();
  if (activation.consumerKind === 'ACCOUNT_RUNTIME') {
    return `Account runtime ${binding || account || activation.consumerKey}`;
  }
  return `Standalone worker ${binding || activation.consumerKey}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function groupBy<T>(values: T[], keyFor: (value: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const value of values) {
    const key = keyFor(value);
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }
  return grouped;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function consoleHttpUrl(value:string|undefined):string|undefined {
  if(!value)return undefined;
  try {const url=new URL(value);return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;} catch {return undefined;}
}
