import { compactConfiguredMessages, seedConfiguredPackMessages } from '../../i18n/messageCatalogs';
import { cachedProfilesMode, type ProfilesMode } from '../../governance/units/unitResolver';
import { migrateMemberRules } from "./memberRulesMigration";
import { assertRulesCommandOwner, needsWorkspaceCutover } from './retiredPluginAliases';
import { workspaceDependency, managerId } from './workspacePluginCutover';
import { assertCommunityAdminPredecessorNotInstallable } from './retiredCommunityAdminPlugins';
import { configuredTextLocale } from '../../i18n/configuredTextContext';
import { I18nService } from '../../i18n/i18nService';
import { sourceSeededTextInLocale } from '../../i18n/seededTextLocale';
import { preserveLocalizedTextTree, resolveLocalizedTextTree } from '../../../../packages/plugin-sdk/src/configuration';
import { importPluginModule } from './pluginModule';
import { currentScopeClockContext } from '../../governance/scopes/scopeClockContext';
import { ScopeClockService, bindScopeClockDefaults, preserveStoredScopeClockDefaults, type ScopeClockContext, type GroupTimezoneResolver } from '../../governance/scopes/scopeClock';
import {
  rm,
  stat
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  EnrollmentStatus,
  PermissionEffect,
  PluginInstallationStatus,
  PluginMigrationStatus,
  PluginRuntimeActivationState,
  type PluginInstallation,
  type PluginRuntimeActivation,
  type PluginTrustLevel,
  Prisma,
  type PrismaClient,
  type BotProfile
} from '@prisma/client';
import { prisma } from '../../db/prisma';
import { PLUGIN_MANIFESTS } from '../registry';
import type { PluginManifest } from '../manifest';
import { pluginOwnsRolePermission } from '../../../../packages/plugin-sdk/src/manifest';
import { validatePluginIdentity, validatePluginManifest, type PluginDependency } from '../manifest';
import type { TranslateFn } from '../../i18n';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { logger as defaultLogger } from '../../logging/logger';
import type { BotPlugin, PluginLifecycleContext } from '../types';
import { pluginConfigurationMigrator } from './pluginConfigurationMigration';
import { ownsPluginDataResource } from '../pluginOwnedData';
import type { PluginRuntimeSource } from './pluginRuntimeLoader';
import type { PluginIdentityConfigMutationResult } from '../runtime/pluginRuntimeContext';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { satisfiesSemverRange } from '../semver';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import {
  assertPluginPackageDeclaresIdentity,
  assertPluginPackageDeclaresRelationships,
  assertRegistryRelationshipsMatchPackage,
  assertRuntimeManifestMatchesPackage,
  extractBotPlugin,
  isPackageCompatibleWithCore,
  normalizePluginDependency,
  PLUGIN_PACKAGE_SCHEMA_VERSION,
  packageManifestToStoredManifest,
  pluginPackageManifestSchema,
  readPluginPackageManifest,
  resolvePluginEntrypoint,
  type PluginPackageManifest
} from './pluginPackageManifest';
import { assertPluginOperatorConsoleRuntimeCoverage } from './pluginOperatorConsoleMetadata';
import {
  loadPluginRegistryIndexes,
  registryVersions,
  selectCompatibleRegistryVersion,
  type PluginRegistryIndex,
  type RegistryPluginVersion
} from './pluginRegistryIndex';
import {
  PluginPackageSourceService,
  type PluginInstallSource,
  type PreparedPluginPackage
} from './pluginPackageSource';
import { PrismaPluginDataStore } from './pluginDataStore';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  pluginDatabaseFilePath,
  pluginDatabaseFilePaths,
  type PluginDataHome
} from '../runtime/pluginDatabase';
import {
  isTrustLevelLoadable,
  type PluginLoadPolicy
} from './pluginTrust';
import {
  DEFAULT_WHATSAPP_ACCOUNT_ID,
  resolveRuntimeBindingId,
  resolveWhatsAppAccountId
} from '../../tenancy/accountTenant';
import type { PluginDatabaseManifest } from '../manifest';
import { migrateOfficialPluginIds } from './officialPluginIdMigration';
import { GLOBAL_PLUGIN_RUNTIME_REVISION_ID } from '../runtime/pluginRuntimeRevisionService';
import {
  PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS,
  pluginRemovalStateSchema,
  type PluginRemovalCoordinator,
  type PluginRemovalPendingAccount,
  type PluginRemovalPendingConsumer,
  type PluginRemovalQuiescenceResult,
  type PluginRemovalState
} from './pluginRemovalState';

type ScopeConfigEntry = {
  scopeId: string;
  config: Record<string, unknown>;
};

type IdentityConfigEntry = {
  identityId: string;
  scopeId: string | null;
  config: Record<string, unknown>;
};

export type ConfigEntry = ScopeConfigEntry | IdentityConfigEntry;

export type PluginDispatchConfigResolution =
  | {
      kind: 'enabled';
      pluginId: string;
      scopeId: string;
      config: Record<string, unknown>;
      sources: ConfigEntry[];
    }
  | {
      kind: 'invalid-config';
      pluginId: string;
      scopeId: string;
      error: unknown;
    };

export interface PluginManagerOptions {
  /** Bot Profiles v2 switch; read from BotSetting (cached) when absent. */
  profilesMode?: (() => Promise<ProfilesMode>) | undefined;
  enqueueScopeConfigurationChange?: (pluginId: string, scopeId: string, jobName?: 'scope.configuration.changed' | 'scope.help.changed') => Promise<void>;
  installDir?: string | undefined;
  registryIndexPaths?: string[] | undefined;
  registryIndexes?: PluginRegistryIndex[] | undefined;
  allowSideload?: boolean | undefined;
  allowLocalDev?: boolean | undefined;
  allowUnverifiedLoad?: boolean | undefined;
  maxPackageBytes?: number | undefined;
  packageSource?: PluginPackageSourceService | undefined;
  whatsAppAccountId?: string | undefined;
  runtimeBindingId?: string | undefined;
  pluginDatabaseDir?: string | undefined;
  runtimePluginSources?: readonly PluginRuntimeSource[] | undefined;
  /** Bot Profiles v2: the crew's folder for plugins that share their data across the crew (crewPluginData.ts). */
  crewDataHome?: PluginDataHome | undefined;
  runSourceBackedDataMigrations?: boolean | undefined;
  requestRuntimeActivation?: PluginRuntimeActivationRequester | undefined;
  coordinatePluginRemoval?: PluginRemovalCoordinator | undefined;
}

export type PluginRuntimeActivationReason =
  | 'plugin.install'
  | 'plugin.install-source'
  | 'plugin.update'
  | 'plugin.remove'
  | 'plugin.verify'
  | 'plugin.trust'
  | 'plugin.reload';

export interface PluginRuntimeActivationRequest {
  reason: PluginRuntimeActivationReason;
  pluginIds: string[];
  requestedBy?: string | undefined;
  force?: boolean | undefined;
}

export interface PluginRuntimeActivationRequestResult {
  desiredRevision: number;
  activateAfter: Date;
  revisionChanged: boolean;
  coalesced: boolean;
}

export type PluginRuntimeActivationRequester = (
  input: PluginRuntimeActivationRequest
) => Promise<PluginRuntimeActivationRequestResult>;

export type PluginConfigMutationResult =
  | { kind: 'unknown-plugin'; pluginId: string }
  | { kind: 'unknown-key'; pluginId: string; key: string; knownKeys: string[] }
  | { kind: 'invalid-config'; pluginId: string; reason: string }
  | {
      kind: 'noop';
      reason: 'key-not-set' | 'already-default';
      pluginId: string;
      scopeId: string;
      key?: string | undefined;
      removedKeys: number;
    }
  | {
      kind: 'updated';
      pluginId: string;
      scopeId: string;
      removedKeys: number;
      removedKey?: string | undefined;
    };

export interface PluginLifecycleSummary {
  pluginId: string;
  version: string;
  status: string;
  trustLevel: PluginTrustLevel;
  sourceKind: string;
  runtimeActivation?: PluginRuntimeActivationRequestResult | undefined;
}

export interface EnabledPluginScope {
  scopeId: string;
  kind: BotProfile['kind'];
  name: string;
}

export type PluginRemoveResult =
  | { kind: 'not-installed'; pluginId: string }
  | { kind: 'enabled'; pluginId: string; enabledScopes: string[] }
  | { kind: 'required-by'; pluginId: string; dependents: string[] }
  | {
      kind: 'removal-options-conflict';
      pluginId: string;
      activePurgeData: boolean;
      requestedPurgeData: boolean;
    }
  | {
      kind: 'removing';
      pluginId: string;
      removalGeneration: string;
      pendingConsumers: PluginRemovalPendingConsumer[];
      pendingAccounts: PluginRemovalPendingAccount[];
      runtimeActivation?: PluginRuntimeActivationRequestResult | undefined;
    }
  | {
      kind: 'removed';
      pluginId: string;
      disabledPlugins: string[];
      purgedDatabaseFiles: number;
      purgedDatabaseBytes: number;
      runtimeActivation?: PluginRuntimeActivationRequestResult | undefined;
    };

export type PluginRemovalAbandonResult =
  | { kind: 'not-removing'; pluginId: string }
  | {
      kind: 'updated';
      pluginId: string;
      removalGeneration: string;
      abandonedConsumers: Array<{ consumerKey: string; processInstanceId: string }>;
    };

export interface PluginDatabaseFileSummary {
  name: string;
  engine: 'sqlite';
  scope: 'account';
  migrations: string;
  path: string;
  exists: boolean;
  sizeBytes: number;
  sidecarBytes: number;
  totalBytes: number;
}

export type PluginVerifyResult =
  | { kind: 'not-installed'; pluginId: string }
  | {
      kind: 'verified';
      pluginId: string;
      checksumSha256: string;
      trustLevel: PluginTrustLevel;
      runtimeActivation?: PluginRuntimeActivationRequestResult | undefined;
    };

export type PluginTrustResult =
  | { kind: 'not-installed'; pluginId: string }
  | {
      kind: 'updated';
      pluginId: string;
      trustLevel: PluginTrustLevel;
      runtimeActivation?: PluginRuntimeActivationRequestResult | undefined;
    };

export interface PluginReloadResult {
  pluginIds: string[];
  runtimeActivation: PluginRuntimeActivationRequestResult;
}

/**
 * Permission actions a plugin's manifest needs in the policy catalog: its declared permissions,
 * plus the name of every assistant read that has no method permissions. PluginServiceRegistry
 * authorizes such a read by its own name (members pass through the current-group allowance,
 * and an explicit denial still wins), and the policy engine refuses any action it doesn't know.
 */
export function pluginPermissionActions(manifest: {
  requiredPermissions?: readonly string[] | undefined;
  services?: readonly {
    methods: readonly {
      assistantRead?: { name: string } | undefined;
      requiredPermissions?: readonly string[] | undefined;
    }[];
  }[] | undefined;
}): string[] {
  const readActions = (manifest.services ?? []).flatMap((service) => service.methods)
    .flatMap((method) => method.assistantRead && !method.requiredPermissions?.length ? [method.assistantRead.name] : []);
  return [...new Set([...(manifest.requiredPermissions ?? []), ...readActions])];
}

// Plugins see these errors through configFor, setConfig and enabledFor, and released plugins
// match the text (Poll Assistant's cleanup treats it as "use defaults" for a scope this
// account no longer holds). It is part of Core API 0.3: keep it, whatever the console says.
function unknownPluginScope(scopeId: string): Error {
  return new Error(`Unknown scope: ${scopeId}`);
}

export class PluginManager {
  private groupTimezoneResolver?: GroupTimezoneResolver;

  setGroupTimezoneResolver(resolver: GroupTimezoneResolver): void { this.groupTimezoneResolver = resolver; }

  clockFor(scopeId: string, context: ScopeClockContext = currentScopeClockContext(scopeId)) {
    return new ScopeClockService(this.db, this.whatsAppAccountId, this.groupTimezoneResolver, this.profilesMode).clockFor(scopeId, context);
  }

  /** Bot Profiles v2: a unit's clock where this bot uses no profile there (its own defaults' time, else UTC). */
  defaultsClockFor(scopeId: string) {
    return new ScopeClockService(this.db, this.whatsAppAccountId, undefined, this.profilesMode).defaultsClockFor(scopeId);
  }

  private async resolvedConfig(manifest: PluginManifest, scopeId: string, merged: Record<string, unknown>, clockContext?: ScopeClockContext, forSave = false, actorIdentityId?: string): Promise<Record<string, unknown>> {
    const paths = manifest.scopeClock?.timezoneConfigPaths;
    const seeded = await seedConfiguredPackMessages(this.db, this.whatsAppAccountId, scopeId, manifest, merged);
    const config = paths?.length
      ? bindScopeClockDefaults(seeded, manifest.scopeClock!, (await this.clockFor(scopeId, clockContext)).timezone)
      : seeded;
    if (!forSave && manifest.configuration?.localizedText) {
      let locale = configuredTextLocale(scopeId);
      if (!locale) {
        const i18n = new I18nService({ db: this.db, whatsAppAccountId: this.whatsAppAccountId });
        await i18n.loadInstalledLanguagePacks();
        const resolved = actorIdentityId ? await i18n.resolveIdentityLocale(actorIdentityId, scopeId) : await i18n.resolveScopeLocale(scopeId);
        locale = { locale: resolved.locale, fallbackLocales: i18n.localeFallbackChain(resolved.locale, resolved.languagePackScopes) };
      }
      return (manifest.runtimeConfigSchema ?? manifest.configSchema).parse(resolveLocalizedTextTree(manifest.configuration.configuredMessages ? manifest.configSchema.parse(config) : config, locale.locale, locale.fallbackLocales));
    }
    return (forSave ? manifest.configSchema : manifest.runtimeConfigSchema ?? manifest.configSchema).parse(config);
  }

  private readonly manifests: readonly PluginManifest[];
  private readonly runtimePluginSources: Map<string, PluginRuntimeSource>;
  private readonly crewDataHome: PluginDataHome | undefined;
  private readonly identityAddresses: IdentityAddressService;
  private readonly policy: PluginLoadPolicy;
  private readonly packageSource: PluginPackageSourceService;
  private readonly whatsAppAccountId: string;
  private readonly explicitWhatsAppAccountId: string | undefined;
  private readonly runtimeBindingId: string;
  private readonly pluginDatabaseDir: string;
  private registryIndexes?: PluginRegistryIndex[] | undefined;

  private readonly profilesMode: () => Promise<ProfilesMode>;

  constructor(
    private readonly db: PrismaClient = prisma,
    manifests: readonly PluginManifest[] = PLUGIN_MANIFESTS,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly options: PluginManagerOptions = {}
  ) {
    this.manifests = [...manifests];
    this.crewDataHome = options.crewDataHome;
    this.runtimePluginSources = new Map(
      (options.runtimePluginSources ?? []).map((source) => [source.plugin.manifest.pluginId, source])
    );
    this.identityAddresses = new IdentityAddressService(db);
    this.profilesMode = options.profilesMode ?? cachedProfilesMode(db);
    this.policy = {
      allowLocalDev: options.allowLocalDev ?? false,
      allowUnverifiedLoad: options.allowUnverifiedLoad ?? false,
    };
    this.explicitWhatsAppAccountId = options.whatsAppAccountId?.trim() || undefined;
    this.whatsAppAccountId = resolveWhatsAppAccountId(this.explicitWhatsAppAccountId);
    this.runtimeBindingId = resolveRuntimeBindingId(options.runtimeBindingId, this.whatsAppAccountId);
    this.pluginDatabaseDir = options.pluginDatabaseDir ?? '/app/data/plugin-databases';
    this.packageSource = options.packageSource ?? new PluginPackageSourceService({
      installDir: options.installDir ?? '/app/data/plugin-installations',
      policy: this.policy,
      maxPackageBytes: options.maxPackageBytes
    });
    this.registryIndexes = options.registryIndexes;
  }

  async syncDefinitions(): Promise<void> {
    await migrateOfficialPluginIds(this.db, {
      pluginDatabaseDir: this.pluginDatabaseDir,
      whatsAppAccountId: this.whatsAppAccountId
    });
    for (const manifest of this.manifests) {
      validatePluginManifest(manifest);
      await this.db.pluginDefinition.upsert({
        where: { pluginId_version: { pluginId: manifest.pluginId, version: manifest.version } },
        create: {
          pluginId: manifest.pluginId,
          version: manifest.version,
          name: manifest.name ?? manifest.package?.name ?? manifest.pluginId,
          description: this.defaultDescription(manifest),
          manifestJson: toJsonInput(storedManifestFromRuntime(manifest)),
          compatibilityJson: toJsonInput({ coreApiRange: manifest.coreApiRange, coreApiVersion: PLUGIN_CORE_API_VERSION }),
          dependencyJson: toJsonInput(manifest.dependencies ?? []),
          checksumSha256: manifest.package?.checksumSha256 ?? null
        },
        update: {
          name: manifest.name ?? manifest.package?.name ?? manifest.pluginId,
          description: this.defaultDescription(manifest),
          manifestJson: toJsonInput(storedManifestFromRuntime(manifest)),
          compatibilityJson: toJsonInput({ coreApiRange: manifest.coreApiRange, coreApiVersion: PLUGIN_CORE_API_VERSION }),
          dependencyJson: toJsonInput(manifest.dependencies ?? []),
          checksumSha256: manifest.package?.checksumSha256 ?? null
        }
      });
      await this.syncPermissionActions(
        pluginPermissionActions(manifest),
        (action) => `Allows ${action} for ${manifest.pluginId}.`
      );
      await this.syncSourceBackedInstallation(manifest);
      await this.syncPluginRoles(manifest.pluginId, manifest.roles ?? [], manifest.defaultMessages);
    }
    await this.syncInstalledDefinitions();
  }

  /**
   * Prepare source-backed account databases before plugin services can open them.
   *
   * Schema preparation intentionally does not claim the lifecycle ledger target:
   * the authoritative APPLIED row is written only after migrateData succeeds. Both
   * phases use the same account/plugin lock, so startup, lifecycle work, and
   * different deployed data versions cannot mutate the same SQLite database
   * concurrently.
   */
  async prepareSourceBackedDatabases(): Promise<void> {
    await migrateMemberRules(this.db, this.whatsAppAccountId, this.manifests);
    for (const source of this.runtimePluginSources.values()) {
      if ((source.plugin.manifest.databases ?? []).length === 0) {
        continue;
      }
      const manifest = source.plugin.manifest;
      const home = this.dataHomeFor(source.plugin);
      await this.withPluginDataMigrationLock(manifest.pluginId, async () => {
        await migratePluginDatabases({
          rootDir: home.rootDir,
          whatsAppAccountId: home.owner,
          pluginId: manifest.pluginId,
          declarations: manifest.databases ?? [],
          packageDir: source.packageDir,
          logger: defaultLogger.child({ pluginId: manifest.pluginId })
        });
      });
    }
  }

  listManifests(): PluginManifest[] {
    return [...this.manifests];
  }

  async isEnabled(pluginId: string, scopeId: string): Promise<boolean> {
    if (!(await this.scopeBelongsToInstance(scopeId))) {
      return false;
    }
    const scopeIds = await this.scopeLineage(scopeId);
    const instances = await this.db.pluginInstance.findMany({
      where: {
        pluginId,
        botProfileId: { in: scopeIds },
        enabled: true
      }
    });
    return instances.length > 0;
  }

  async listEnabledPluginIds(scopeId: string): Promise<string[]> {
    if (!(await this.scopeBelongsToInstance(scopeId))) {
      return [];
    }
    const scopeIds = await this.scopeLineage(scopeId);
    const instances = await this.db.pluginInstance.findMany({
      where: { botProfileId: { in: scopeIds }, enabled: true },
      orderBy: { pluginId: 'asc' }
    });
    return unique(instances.map((instance) => instance.pluginId));
  }

  async resolveDispatchConfigs(input: {
    clockContexts?: Map<string, ScopeClockContext>;
    pluginIds: string[];
    scopeIds: string[];
  }): Promise<Map<string, Map<string, PluginDispatchConfigResolution>>> {
    const pluginIds = unique(input.pluginIds);
    const scopeIds = unique(input.scopeIds);
    const result = new Map<string, Map<string, PluginDispatchConfigResolution>>();
    if (pluginIds.length === 0 || scopeIds.length === 0) {
      return result;
    }

    const lineageByScope = new Map<string, string[]>();
    for (const scopeId of scopeIds) {
      if (!(await this.scopeBelongsToInstance(scopeId))) {
        lineageByScope.set(scopeId, []);
        continue;
      }
      lineageByScope.set(scopeId, await this.scopeLineage(scopeId));
    }

    const effectiveScopeIds = unique([...lineageByScope.values()].flat());
    if (effectiveScopeIds.length === 0) {
      return result;
    }

    const instances = await this.db.pluginInstance.findMany({
      where: {
        pluginId: { in: pluginIds },
        botProfileId: { in: effectiveScopeIds }
      },
      select: {
        pluginId: true,
        botProfileId: true,
        enabled: true,
        configJson: true
      }
    });
    const instancesByPluginScope = new Map<string, typeof instances[number]>();
    for (const instance of instances) {
      instancesByPluginScope.set(pluginScopeConfigKey(instance.pluginId, instance.botProfileId), instance);
    }

    for (const scopeId of scopeIds) {
      const scopeLineage = lineageByScope.get(scopeId) ?? [];
      if (scopeLineage.length === 0) {
        continue;
      }
      const scopeResult = new Map<string, PluginDispatchConfigResolution>();
      for (const pluginId of pluginIds) {
        const manifest = this.getManifest(pluginId);
        if (!manifest) {
          continue;
        }
        const scopeInstances = scopeLineage
          .map((inheritedScopeId) => instancesByPluginScope.get(pluginScopeConfigKey(pluginId, inheritedScopeId)))
          .filter((instance): instance is NonNullable<typeof instance> => Boolean(instance));
        if (!scopeInstances.some((instance) => instance.enabled)) {
          continue;
        }
        const sources: ConfigEntry[] = [];
        const merged: Record<string, unknown> = {};
        for (const inheritedScopeId of scopeLineage) {
          const instance = instancesByPluginScope.get(pluginScopeConfigKey(pluginId, inheritedScopeId));
          if (!instance) {
            continue;
          }
          const config = asConfigRecord(instance.configJson);
          mergeConfigRecords(merged, config);
          sources.push({ scopeId: inheritedScopeId, config });
        }
        try {
          scopeResult.set(pluginId, {
            kind: 'enabled',
            pluginId,
            scopeId,
            config: await this.resolvedConfig(manifest, scopeId, merged, input.clockContexts?.get(scopeId)),
            sources
          });
        } catch (error) {
          scopeResult.set(pluginId, {
            kind: 'invalid-config',
            pluginId,
            scopeId,
            error
          });
        }
      }
      if (scopeResult.size > 0) {
        result.set(scopeId, scopeResult);
      }
    }

    return result;
  }

  async listEnabledScopes(pluginId: string): Promise<EnabledPluginScope[]> {
    const runtimeBindingId = this.runtimeBindingId;
    // Bot Profiles v2: the shared profiles this bot uses (in a group it acts in, or privately with someone).
    const usedByThisBot = (await this.profilesMode()).v2
      ? { OR: [
          { chats: { some: { group: { runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED, standsAside: false } } } },
          { privateChats: { some: { runtimeBindingId } } }
        ] }
      : { whatsAppAccountId: this.whatsAppAccountId };
    const instances = await this.db.pluginInstance.findMany({
      where: {
        pluginId,
        enabled: true,
        botProfile: usedByThisBot
      },
      include: {
        botProfile: {
          select: {
            id: true,
            kind: true,
            name: true
          }
        }
      },
      orderBy: { botProfileId: 'asc' }
    });
    return instances.map((instance) => ({
      scopeId: instance.botProfile.id,
      kind: instance.botProfile.kind,
      name: instance.botProfile.name
    }));
  }

  describe(pluginId: string, t?: TranslateFn | undefined): string {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return t ? t('core.plugin.unknown', { pluginId }) : `Unknown plugin: ${pluginId}`;
    }
    return t ? t(manifest.descriptionKey) : this.defaultDescription(manifest);
  }

  async listRegistry(pluginId?: string | undefined): Promise<string[]> {
    const indexes = await this.getRegistryIndexes();
    return registryVersions(indexes, pluginId).map((entry) => [
      `${entry.plugin.pluginId}@${entry.version.version}`,
      `from=${entry.registry.registryName}`,
      `compatible=${entry.compatible}`,
      `trust=${entry.plugin.trust}`,
      `checksum=${entry.version.checksumSha256 ? 'yes' : 'no'}`,
      `source=${entry.version.source.kind}`
    ].join(' '));
  }

  async listPluginSummaries(scopeId?: string | undefined): Promise<string[]> {
    const installed = await this.installedPluginMap();
    const registry = await this.getRegistryIndexes().catch(() => []);
    const registryIds = new Set(registryVersions(registry).map((entry) => entry.plugin.pluginId));
    const pluginIds = new Set([
      ...this.manifests.map((manifest) => manifest.pluginId),
      ...installed.keys(),
      ...registryIds
    ]);
    const enabledIds = new Set(scopeId
      ? (await Promise.all([...pluginIds].map(async (pluginId) => ({
          pluginId,
          enabled: await this.isEnabled(pluginId, scopeId)
        }))))
          .filter((entry) => entry.enabled)
          .map((entry) => entry.pluginId)
      : []);
    return [...pluginIds].sort().map((pluginId) => {
      const manifest = this.getManifest(pluginId);
      const installation = installed.get(pluginId);
      return [
        `${pluginId}${manifest ? `: ${this.defaultDescription(manifest)}` : ''}`,
        `listed=${registryIds.has(pluginId)}`,
        `installed=${Boolean(installation)}`,
        `enabled=${enabledIds.has(pluginId)}`
      ].join(' ');
    });
  }

  async install(pluginId: string, version?: string | undefined, actorIdentityId?: string | undefined): Promise<PluginLifecycleSummary> {
    const changedPluginIds = new Set<string>();
    let result: PluginLifecycleSummary;
    try {
      result = await this.installFromRegistry(pluginId, version, actorIdentityId, [], changedPluginIds);
    } catch (error) {
      await this.requestPartialInstallActivation('plugin.install', changedPluginIds, actorIdentityId);
      throw error;
    }
    return this.withRuntimeActivation(result, 'plugin.install', [...changedPluginIds], actorIdentityId);
  }

  async installSource(
    sourceKind: string,
    sourceUri: string,
    trustLevel?: PluginTrustLevel | undefined,
    actorIdentityId?: string | undefined
  ): Promise<PluginLifecycleSummary> {
    const source = parseInstallSource(sourceKind, sourceUri);
    const prepared = await this.packageSource.prepare({ source, trustLevel });
    const result = await this.installPreparedPackage(prepared, actorIdentityId);
    return this.withRuntimeActivation(result, 'plugin.install-source', [result.pluginId], actorIdentityId);
  }

  async update(pluginId: string, version?: string | undefined, actorIdentityId?: string | undefined,
    beforeChange?: (id: string, version: string) => Promise<void>): Promise<PluginLifecycleSummary> {
    const changedPluginIds = new Set<string>();
    let result: PluginLifecycleSummary;
    try {
      result = await this.installFromRegistry(pluginId, version, actorIdentityId, [], changedPluginIds, beforeChange);
    } catch (error) {
      await this.requestPartialInstallActivation('plugin.update', changedPluginIds, actorIdentityId);
      throw error;
    }
    return this.withRuntimeActivation(result, 'plugin.update', [...changedPluginIds], actorIdentityId);
  }

  async remove(pluginId: string, input: {
    force?: boolean | undefined;
    purgeData?: boolean | undefined;
    actorIdentityId?: string | undefined;
  } = {}): Promise<PluginRemoveResult> {
    const installation = await this.removableInstallation(pluginId);
    if (!installation) {
      return { kind: 'not-installed', pluginId };
    }
    if (!this.options.coordinatePluginRemoval) {
      throw new Error(
        `Removing plugin ${pluginId} requires the platform-wide durable removal coordinator.`
      );
    }
    if (!this.options.requestRuntimeActivation) {
      throw new Error(
        `Removing plugin ${pluginId} requires the global plugin runtime activation coordinator.`
      );
    }
    if (installation.status === PluginInstallationStatus.REMOVING) {
      const removal = pluginRemovalStateSchema.parse(installation.removalStateJson);
      if (input.purgeData !== undefined && input.purgeData !== removal.purgeData) {
        return {
          kind: 'removal-options-conflict',
          pluginId,
          activePurgeData: removal.purgeData,
          requestedPurgeData: input.purgeData
        };
      }
      return await this.resumeRemoval(installation, input.actorIdentityId);
    }
    const enabled = await this.db.pluginInstance.findMany({ where: { pluginId, enabled: true } });
    if (enabled.length > 0 && !input.force) {
      return { kind: 'enabled', pluginId, enabledScopes: enabled.map((instance) => instance.botProfileId) };
    }
    const dependents = await this.requiredDependents(pluginId);
    if (dependents.length > 0 && !input.force) {
      return { kind: 'required-by', pluginId, dependents };
    }
    const disabledPlugins = unique([pluginId, ...dependents]);
    const removal = await this.beginRemoval(installation, {
      purgeData: input.purgeData === true,
      force: input.force === true,
      disabledPlugins
    });
    const targetedRemoval = await this.persistRemovalTarget(
      installation,
      removal,
      input.actorIdentityId
    );
    await this.recordLifecycleAudit({
      actorIdentityId: input.actorIdentityId,
      action: 'plugin.removal.started',
      targetJson: {
        pluginId,
        version: installation.version,
        removalGeneration: removal.generation,
        force: removal.force,
        purgeData: removal.purgeData,
        disabledPlugins,
        expectedConsumers: removal.consumers.map((consumer) => ({
          consumerKey: consumer.consumerKey,
          processInstanceId: consumer.processInstanceId
        })),
        expectedAccounts: removal.requiresOwnedDataAcks ? removal.accountIds : []
      }
    });
    return {
      kind: 'removing',
      pluginId,
      removalGeneration: removal.generation,
      pendingConsumers: removal.consumers.map((consumer) => ({
        consumerKey: consumer.consumerKey,
        expectedProcessInstanceId: consumer.processInstanceId,
        observedProcessInstanceId: consumer.processInstanceId,
        detail: 'Awaiting the snapshotted runtime consumer drain acknowledgement.'
      })),
      pendingAccounts: removal.requiresOwnedDataAcks
        ? removal.accountIds.map((whatsAppAccountId) => ({
            whatsAppAccountId,
            detail: 'Awaiting account-local plugin-owned data cleanup acknowledgement.'
          }))
        : [],
      runtimeActivation: targetedRemoval.runtimeActivation
    };
  }

  async abandonRemovalConsumers(pluginId: string, input: {
    consumers: Array<{ consumerKey: string; processInstanceId: string }>;
    actorIdentityId: string;
  }): Promise<PluginRemovalAbandonResult> {
    if (input.consumers.length === 0) {
      throw new Error('At least one exact runtime consumer process must be selected for abandonment.');
    }
    const installation = await this.removingInstallation(pluginId);
    if (!installation) {
      return { kind: 'not-removing', pluginId };
    }
    const actorIdentityId = await this.requireActorIdentityId(input.actorIdentityId);
    const requested = unique(input.consumers.map((consumer) =>
      `${consumer.consumerKey}\0${consumer.processInstanceId}`
    ));
    const updated = await this.withPluginDataMigrationLock(pluginId, async (ledger) => {
      const current = await ledger.pluginInstallation.findUnique({ where: { id: installation.id } });
      if (!current || current.status !== PluginInstallationStatus.REMOVING) {
        throw new Error(`Plugin ${pluginId} is no longer in REMOVING state.`);
      }
      const removal = pluginRemovalStateSchema.parse(current.removalStateJson);
      const snapshotByKey = new Map(removal.consumers.map((consumer) => [
        `${consumer.consumerKey}\0${consumer.processInstanceId}`,
        consumer
      ]));
      for (const key of requested) {
        if (!snapshotByKey.has(key)) {
          throw new Error('A requested runtime process is not part of the durable removal snapshot.');
        }
      }
      const existingKeys = new Set(removal.abandonedConsumers.map((consumer) =>
        `${consumer.consumerKey}\0${consumer.processInstanceId}`
      ));
      const abandonedAt = new Date().toISOString();
      const additions = requested
        .filter((key) => !existingKeys.has(key))
        .map((key) => {
          const consumer = snapshotByKey.get(key)!;
          return {
            consumerKey: consumer.consumerKey,
            processInstanceId: consumer.processInstanceId,
            abandonedAt,
            actorIdentityId
          };
        });
      const next: PluginRemovalState = {
        ...removal,
        abandonedConsumers: [...removal.abandonedConsumers, ...additions]
      };
      await ledger.pluginInstallation.update({
        where: { id: installation.id },
        data: { removalStateJson: toJsonInput(next) }
      });
      return { removal: next, additions };
    }, pluginRemovalStateSchema.parse(installation.removalStateJson).accountIds);
    const abandonedConsumers = updated.additions.map((consumer) => ({
      consumerKey: consumer.consumerKey,
      processInstanceId: consumer.processInstanceId
    }));
    if (abandonedConsumers.length > 0) {
      await this.recordLifecycleAudit({
        actorIdentityId,
        action: 'plugin.removal.consumer_abandoned',
        targetJson: {
          pluginId,
          removalGeneration: updated.removal.generation,
          abandonedConsumers
        }
      });
    }
    return {
      kind: 'updated',
      pluginId,
      removalGeneration: updated.removal.generation,
      abandonedConsumers
    };
  }

  async verify(pluginId: string, actorIdentityId?: string | undefined): Promise<PluginVerifyResult> {
    const installation = await this.activeInstallation(pluginId);
    if (!installation) {
      return { kind: 'not-installed', pluginId };
    }
    const checksumSha256 = installation.installedPath
      ? await this.packageSource.checksumPath(installation.installedPath)
      : installation.checksumSha256 ?? '';
    const trustLevel = checksumSha256 === installation.checksumSha256
      ? installation.trustLevel
      : 'UNSAFE';
    await this.db.pluginInstallation.update({
      where: { id: installation.id },
      data: {
        // Verification must never rewrite the release's pinned archive identity.
        trustLevel,
        lastVerifiedAt: new Date(),
        lastError: trustLevel === 'UNSAFE' ? 'Checksum changed since installation.' : null
      }
    });
    await this.recordLifecycleAudit({
      actorIdentityId,
      action: 'plugin.verified',
      targetJson: { pluginId, checksumSha256, trustLevel }
    });
    const runtimeActivation = await this.requestRuntimeActivation(
      'plugin.verify',
      [pluginId],
      actorIdentityId
    );
    return {
      kind: 'verified',
      pluginId,
      checksumSha256,
      trustLevel,
      ...(runtimeActivation ? { runtimeActivation } : {})
    };
  }

  async trust(pluginId: string, trustLevel: Exclude<PluginTrustLevel, 'OFFICIAL'>, actorIdentityId?: string | undefined): Promise<PluginTrustResult> {
    const installation = await this.activeInstallation(pluginId);
    if (!installation) {
      return { kind: 'not-installed', pluginId };
    }
    await this.db.pluginInstallation.update({
      where: { id: installation.id },
      data: { trustLevel }
    });
    await this.recordLifecycleAudit({
      actorIdentityId,
      action: 'plugin.trust.updated',
      targetJson: { pluginId, previousTrustLevel: installation.trustLevel, trustLevel }
    });
    const runtimeActivation = await this.requestRuntimeActivation(
      'plugin.trust',
      [pluginId],
      actorIdentityId
    );
    return {
      kind: 'updated',
      pluginId,
      trustLevel,
      ...(runtimeActivation ? { runtimeActivation } : {})
    };
  }

  async reload(
    pluginId?: string | undefined,
    actorIdentityId?: string | undefined
  ): Promise<PluginReloadResult> {
    const installed = await this.db.pluginInstallation.findMany({
      where: {
        status: PluginInstallationStatus.INSTALLED,
        ...(pluginId ? { pluginId } : {})
      },
      orderBy: [{ pluginId: 'asc' }]
    });
    const pluginIds = installed.map((installation) => installation.pluginId);
    const runtimeActivation = await this.requestRuntimeActivation(
      'plugin.reload',
      pluginIds,
      actorIdentityId,
      true
    );
    if (!runtimeActivation) {
      throw new Error('Plugin runtime activation requester is not configured.');
    }
    return { pluginIds, runtimeActivation };
  }

  async pluginDatabaseSummaries(pluginId: string): Promise<PluginDatabaseFileSummary[]> {
    const installation = await this.activeInstallation(pluginId);
    const declarations = this.databaseDeclarationsFor(pluginId, installation);
    const summaries: PluginDatabaseFileSummary[] = [];
    const home = this.dataHomeFor(this.runtimePluginSources.get(pluginId)?.plugin);
    for (const declaration of declarations) {
      const filePath = pluginDatabaseFilePath(home.rootDir, home.owner, pluginId, declaration);
      const fileStats = await Promise.all(
        pluginDatabaseFilePaths(home.rootDir, home.owner, pluginId, declaration).map(fileSummary)
      );
      const [main, ...sidecars] = fileStats;
      const sidecarBytes = sidecars.reduce((sum, entry) => sum + entry.sizeBytes, 0);
      const totalBytes = fileStats.reduce((sum, entry) => sum + entry.sizeBytes, 0);
      summaries.push({
        name: declaration.name,
        engine: declaration.engine,
        scope: declaration.scope,
        migrations: declaration.migrations,
        path: filePath,
        exists: Boolean(main?.exists || sidecars.some((entry) => entry.exists)),
        sizeBytes: main?.sizeBytes ?? 0,
        sidecarBytes,
        totalBytes
      });
    }
    return summaries;
  }

  async scopeConfigurationChanged(manifest: PluginManifest, scopeId: string, enabled = true): Promise<void> {
    const enqueue = this.options.enqueueScopeConfigurationChange;
    if (!enqueue) return;
    if (enabled && manifest.backgroundJobs?.includes('scope.configuration.changed')) await enqueue(manifest.pluginId, scopeId, 'scope.configuration.changed');
    const listeners = this.manifests.filter(candidate => candidate.pluginId !== manifest.pluginId && candidate.backgroundJobs?.includes('scope.help.changed'));
    if (!listeners.length) return;
    const changedLineage = await this.scopeLineage(scopeId);
    for (const listener of listeners) {
      for (const owner of await this.listEnabledScopes(listener.pluginId)) {
        if (changedLineage.includes(owner.scopeId) || (await this.scopeLineage(owner.scopeId)).includes(scopeId)) {
          await enqueue(listener.pluginId, owner.scopeId, 'scope.help.changed');
        }
      }
    }
  }

  /** Text a scope has not stored yet is a seed: it starts in the scope's language when the plugin ships it. */
  private async seedTextInScopeLocale(manifest: { configuration?: { localizedText?: boolean | undefined } | undefined }, scopeId: string, config: unknown, stored: unknown): Promise<void> {
    if (!manifest.configuration?.localizedText || !config || typeof config !== 'object') return;
    const i18n = new I18nService({ db: this.db, whatsAppAccountId: this.whatsAppAccountId });
    await i18n.loadInstalledLanguagePacks();
    sourceSeededTextInLocale(config, stored ?? undefined, (await i18n.resolveScopeLocale(scopeId)).locale);
  }

  async setEnabled(pluginId: string, scopeId: string, enabled: boolean): Promise<void> {
    await this.assertScopeBelongsToInstance(scopeId);
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    if (enabled) {
      if (await this.removingInstallation(pluginId)) {
        throw new Error(`Plugin ${pluginId} is currently being removed and cannot be enabled.`);
      }
      await this.assertPluginCanEnable(pluginId, scopeId);
    }
    const current = await this.db.pluginInstance.findUnique({
      where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } }
    });
    const defaults = await seedConfiguredPackMessages(this.db, this.whatsAppAccountId, scopeId, manifest, {});
    const enabledConfig = configWithEnablement(manifest.configSchema.parse(defaults), current?.configJson, enabled);
    const configJson = compactConfiguredMessages(asConfigRecord(enabledConfig), defaults.messages, asConfigRecord(current?.configJson).messages) as Prisma.InputJsonObject;
    await this.seedTextInScopeLocale(manifest, scopeId, configJson, current?.configJson);
    await this.db.pluginInstance.upsert({
      where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } },
      create: {
        pluginId,
        botProfileId: scopeId,
        enabled,
        configJson
      },
      update: {
        enabled,
        configJson
      }
    });
    await this.scopeConfigurationChanged(manifest, scopeId, enabled);
  }

  async configure(pluginId: string, scopeId: string, config: unknown): Promise<void> {
    await this.assertScopeBelongsToInstance(scopeId);
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    const current = await this.db.pluginInstance.findUnique({
      where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } }
    });
    if (manifest.configuration?.localizedText) config = preserveLocalizedTextTree(config, current?.configJson);
    if (manifest.scopeClock?.timezoneConfigPaths.length && (!config || typeof config !== 'object' || Array.isArray(config))) throw new Error('Plugin configuration must be an object');
    const resolved = manifest.scopeClock?.timezoneConfigPaths.length || manifest.configuration?.configuredMessages
      ? preserveStoredScopeClockDefaults(await this.resolvedConfig(manifest, scopeId, asConfigRecord(config), undefined, true), manifest.scopeClock, asConfigRecord(current?.configJson))
      : manifest.configSchema.parse(config);
    await this.seedTextInScopeLocale(manifest, scopeId, resolved, current?.configJson);
    const defaults = manifest.configuration?.configuredMessages
      ? (await seedConfiguredPackMessages(this.db, this.whatsAppAccountId, scopeId, manifest, {})).messages : undefined;
    const parsed = compactConfiguredMessages(asConfigRecord(resolved), defaults, asConfigRecord(current?.configJson).messages) as Prisma.InputJsonObject;
    await this.db.pluginInstance.upsert({
      where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } },
      create: {
        pluginId,
        botProfileId: scopeId,
        enabled: false,
        configJson: parsed
      },
      update: {
        configJson: {
          ...(asConfigRecord(current?.configJson) as Prisma.InputJsonObject),
          ...parsed
        }
      }
    });
    await this.scopeConfigurationChanged(manifest, scopeId, current?.enabled === true);
  }

  async configureIdentity(
    pluginId: string,
    scopeId: string,
    targetIdentityId: string,
    config: Record<string, unknown>,
    actorIdentityId: string
  ): Promise<PluginIdentityConfigMutationResult> {
    await this.assertScopeBelongsToInstance(scopeId);
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return { kind: 'unknown-plugin', pluginId };
    }
    const knownKeys = manifestConfigKeys(manifest);
    for (const key of Object.keys(config)) {
      if (knownKeys.length > 0 && !knownKeys.includes(key)) {
        return { kind: 'unknown-key', pluginId, key, knownKeys };
      }
    }

    const target = await this.requireIdentity(targetIdentityId);
    const current = await this.db.pluginIdentityConfig.findFirst({
      where: { whatsAppAccountId: this.whatsAppAccountId, pluginId, identityId: target.id, botProfileId: scopeId }
    });
    const currentConfig = asConfigRecord(current?.configJson);
    const nextConfig = { ...currentConfig, ...config };
    const validation = await this.validateEffectiveIdentityConfig(manifest, pluginId, scopeId, target.id, nextConfig);
    if (!validation.ok) {
      return { kind: 'invalid-config', pluginId, reason: validation.reason };
    }

    await this.db.pluginIdentityConfig.upsert({
      where: {
        whatsAppAccountId_pluginId_identityId_botProfileId: {
          whatsAppAccountId: this.whatsAppAccountId,
          pluginId,
          identityId: target.id,
          botProfileId: scopeId
        }
      },
      create: {
        whatsAppAccountId: this.whatsAppAccountId,
        pluginId,
        identityId: target.id,
        botProfileId: scopeId,
        configJson: nextConfig as Prisma.InputJsonObject
      },
      update: {
        configJson: nextConfig as Prisma.InputJsonObject
      }
    });
    await this.auditPluginIdentityConfigMutation({
      actorIdentityId,
      scopeId,
      action: 'plugin.identity_config.updated',
      pluginId,
      targetIdentityId: target.id,
      targetJson: {
        pluginId,
        scopeId,
        identityId: target.id,
        updatedKeys: Object.keys(config),
        sensitiveKeysUpdated: Object.keys(config).filter(isSensitiveConfigKey)
      }
    });
    return {
      kind: 'updated',
      pluginId,
      scopeId,
      identityId: target.id,
      updatedKeys: Object.keys(config),
      removedKeys: 0
    };
  }

  async unsetIdentityConfig(
    pluginId: string,
    scopeId: string,
    targetIdentityId: string,
    key: string,
    actorIdentityId: string
  ): Promise<PluginIdentityConfigMutationResult> {
    await this.assertScopeBelongsToInstance(scopeId);
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return { kind: 'unknown-plugin', pluginId };
    }
    const knownKeys = manifestConfigKeys(manifest);
    if (knownKeys.length > 0 && !knownKeys.includes(key)) {
      return { kind: 'unknown-key', pluginId, key, knownKeys };
    }

    const target = await this.requireIdentity(targetIdentityId);
    const current = await this.db.pluginIdentityConfig.findFirst({
      where: { whatsAppAccountId: this.whatsAppAccountId, pluginId, identityId: target.id, botProfileId: scopeId }
    });
    const currentConfig = asConfigRecord(current?.configJson);
    if (!Object.hasOwn(currentConfig, key)) {
      return {
        kind: 'noop',
        reason: 'key-not-set',
        pluginId,
        scopeId,
        identityId: target.id,
        key,
        removedKeys: 0
      };
    }

    const nextConfig = { ...currentConfig };
    delete nextConfig[key];
    const validation = await this.validateEffectiveIdentityConfig(manifest, pluginId, scopeId, target.id, nextConfig);
    if (!validation.ok) {
      return { kind: 'invalid-config', pluginId, reason: validation.reason };
    }

    if (Object.keys(nextConfig).length === 0) {
      await this.db.pluginIdentityConfig.deleteMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, pluginId, identityId: target.id, botProfileId: scopeId }
      });
    } else if (current) {
      await this.db.pluginIdentityConfig.update({
        where: { id: current.id },
        data: { configJson: nextConfig as Prisma.InputJsonObject }
      });
    }
    await this.auditPluginIdentityConfigMutation({
      actorIdentityId,
      scopeId,
      action: 'plugin.identity_config.unset',
      pluginId,
      targetIdentityId: target.id,
      targetJson: {
        pluginId,
        scopeId,
        identityId: target.id,
        removedKey: key,
        removedKeys: 1,
        sensitiveKey: isSensitiveConfigKey(key)
      }
    });
    return {
      kind: 'updated',
      pluginId,
      scopeId,
      identityId: target.id,
      updatedKeys: [],
      removedKeys: 1,
      removedKey: key
    };
  }

  async unsetConfig(pluginId: string, scopeId: string, key: string, actorIdentityId: string): Promise<PluginConfigMutationResult> {
    await this.assertScopeBelongsToInstance(scopeId);
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return { kind: 'unknown-plugin', pluginId };
    }
    const knownKeys = manifestConfigKeys(manifest);
    if (knownKeys.length > 0 && !knownKeys.includes(key)) {
      return { kind: 'unknown-key', pluginId, key, knownKeys };
    }

    const current = await this.db.pluginInstance.findUnique({
      where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } }
    });
    const currentConfig = asConfigRecord(current?.configJson);
    if (!Object.hasOwn(currentConfig, key)) {
      return { kind: 'noop', reason: 'key-not-set', pluginId, scopeId, key, removedKeys: 0 };
    }

    const nextConfig = { ...currentConfig };
    delete nextConfig[key];
    const validation = await this.validateEffectiveConfig(manifest, pluginId, scopeId, nextConfig);
    if (!validation.ok) {
      return { kind: 'invalid-config', pluginId, reason: validation.reason };
    }

    await this.db.pluginInstance.upsert({
      where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } },
      create: {
        pluginId,
        botProfileId: scopeId,
        enabled: false,
        configJson: nextConfig as Prisma.InputJsonObject
      },
      update: { configJson: nextConfig as Prisma.InputJsonObject }
    });
    await this.scopeConfigurationChanged(manifest, scopeId, current?.enabled === true);
    await this.auditPluginConfigMutation({
      actorIdentityId,
      scopeId,
      action: 'plugin.config.unset',
      pluginId,
      targetJson: {
        pluginId,
        scopeId,
        removedKey: key,
        removedKeys: 1,
        sensitiveKey: isSensitiveConfigKey(key)
      }
    });
    return { kind: 'updated', pluginId, scopeId, removedKeys: 1, removedKey: key };
  }

  async resetConfig(pluginId: string, scopeId: string, actorIdentityId: string): Promise<PluginConfigMutationResult> {
    await this.assertScopeBelongsToInstance(scopeId);
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return { kind: 'unknown-plugin', pluginId };
    }

    const defaults = safeParseConfig(manifest, {});
    if (!defaults.ok) {
      return { kind: 'invalid-config', pluginId, reason: defaults.reason };
    }

    const current = await this.db.pluginInstance.findUnique({
      where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } }
    });
    const currentConfig = asConfigRecord(current?.configJson);
    const removedKeys = Object.keys(currentConfig).length;
    if (removedKeys === 0) {
      return { kind: 'noop', reason: 'already-default', pluginId, scopeId, removedKeys: 0 };
    }

    const validation = await this.validateEffectiveConfig(manifest, pluginId, scopeId, {});
    if (!validation.ok) {
      return { kind: 'invalid-config', pluginId, reason: validation.reason };
    }

    await this.db.pluginInstance.upsert({
      where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } },
      create: {
        pluginId,
        botProfileId: scopeId,
        enabled: false,
        configJson: {}
      },
      update: { configJson: {} }
    });
    await this.scopeConfigurationChanged(manifest, scopeId, current?.enabled === true);
    await this.auditPluginConfigMutation({
      actorIdentityId,
      scopeId,
      action: 'plugin.config.reset',
      pluginId,
      targetJson: {
        pluginId,
        scopeId,
        removedKeys,
        sensitiveKeysRemoved: Object.keys(currentConfig).filter(isSensitiveConfigKey)
      }
    });
    return { kind: 'updated', pluginId, scopeId, removedKeys };
  }

  async status(pluginId: string, scopeId: string): Promise<string> {
    await this.assertScopeBelongsToInstance(scopeId);
    const manifest = this.getManifest(pluginId);
    const installation = await this.activeInstallation(pluginId);
    if (!manifest && !installation) {
      return `Unknown plugin: ${pluginId}`;
    }
    const [instance, enabled, databaseSummaries] = await Promise.all([
      this.db.pluginInstance.findUnique({
        where: { pluginId_botProfileId: { pluginId, botProfileId: scopeId } }
      }),
      this.isEnabled(pluginId, scopeId),
      this.pluginDatabaseSummaries(pluginId)
    ]);
    const effective = manifest
      ? await this.resolveConfig(pluginId, scopeId)
      : { config: {}, sources: [] };
    const dependencyStatus = await this.dependencyStatus(pluginId, scopeId);
    const lines = [
      `${pluginId}@${manifest?.version ?? installation?.version ?? 'unknown'}`,
      ...(this.hasInstallationModel()
        ? [
            `installed=${Boolean(installation)}`,
            `installationVersion=${installation?.version ?? 'none'}`,
            `trustLevel=${installation?.trustLevel ?? 'none'}`,
            `sourceKind=${installation?.sourceKind ?? 'none'}`,
            `compatible=${installation ? this.installationCompatible(installation) : false} core=${PLUGIN_CORE_API_VERSION} range=${installation ? this.installationCoreRange(installation) : 'none'}`,
            `dependencies=${dependencyStatus}`
          ]
        : []),
      `enabled=${enabled}`,
      `databases=${formatDatabaseSummaries(databaseSummaries)}`,
      `directConfig=${JSON.stringify(redactSensitiveConfig(asConfigRecord(instance?.configJson)))}`,
      `effectiveConfig=${JSON.stringify(redactSensitiveConfig(effective.config))}`,
      `inheritance=${effective.sources.map((source) => source.scopeId).join(' -> ') || 'none'}`
    ];
    return lines.join('\n');
  }

  /** Stored scope settings in the same precedence order used for dispatch, before actor overrides and localized text. */
  async resolveScopeInstanceConfig(pluginId: string, scopeId: string) {
    await this.assertScopeBelongsToInstance(scopeId);
    const scopeIds = await this.scopeLineage(scopeId);
    const instances = await this.db.pluginInstance.findMany({
      select: { botProfileId: true, configJson: true, enabled: true },
      where: {
        pluginId,
        botProfileId: { in: scopeIds }
      }
    });
    const byScope = new Map(instances.map((instance) => [instance.botProfileId, asConfigRecord(instance.configJson)]));
    const sources: ConfigEntry[] = [];
    const merged: Record<string, unknown> = {};

    for (const inheritedScopeId of scopeIds) {
      const config = byScope.get(inheritedScopeId);
      if (!config) {
        continue;
      }
      mergeConfigRecords(merged, config);
      sources.push({ scopeId: inheritedScopeId, config });
    }

    return { enabled: instances.some(instance => instance.enabled), config: merged, sources };
  }

  async resolveConfig(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<{ config: Record<string, unknown>; sources: ConfigEntry[] }> {
    const { config: merged, sources } = await this.resolveScopeInstanceConfig(pluginId, scopeId);
    const manifest = this.getManifest(pluginId);
    if (!manifest) throw new Error(`Unknown plugin: ${pluginId}`);

    if (actorIdentityId) {
      const identity = await this.requireIdentity(actorIdentityId);
      const identityConfigs = await this.db.pluginIdentityConfig.findMany({
        where: {
          whatsAppAccountId: this.whatsAppAccountId,
          pluginId,
          identityId: identity.id,
          OR: [
            { botProfileId: null },
            { botProfileId: scopeId }
          ]
        }
      });
      const userWide = identityConfigs.find((config) => config.botProfileId === null);
      if (userWide) {
        const config = asConfigRecord(userWide.configJson);
        mergeConfigRecords(merged, config);
        sources.push({ identityId: identity.id, scopeId: null, config });
      }
      const scoped = identityConfigs.find((config) => config.botProfileId === scopeId);
      if (scoped) {
        const config = asConfigRecord(scoped.configJson);
        mergeConfigRecords(merged, config);
        sources.push({ identityId: identity.id, scopeId, config });
      }
    }

    return {
      config: await this.resolvedConfig(manifest, scopeId, merged, undefined, false, actorIdentityId),
      sources
    };
  }

  private async installFromRegistry(
    pluginId: string,
    version: string | undefined,
    actorIdentityId: string | undefined,
    stack: string[],
    changedPluginIds: Set<string>,
    beforeChange?: (id: string, version: string) => Promise<void>
  ): Promise<PluginLifecycleSummary> {
    if (stack.includes(pluginId)) {
      throw new Error(`Plugin dependency cycle detected: ${[...stack, pluginId].join(' -> ')}`);
    }
    const indexes = await this.getRegistryIndexes();
    const selection = selectCompatibleRegistryVersion(indexes, pluginId, version);
    if (!selection) {
      throw new Error(`Plugin ${pluginId}${version ? `@${version}` : ''} was not found in WABS or another configured plugin source.`);
    }
    if (selection.plugin.supersededBy) throw new Error(`Plugin ${pluginId} was replaced by ${selection.plugin.supersededBy}.`);
    if (!selection.compatible) {
      throw new Error(`Plugin ${pluginId}@${selection.version.version} requires core API ${selection.version.coreApiRange}; current core API is ${PLUGIN_CORE_API_VERSION}.`);
    }
    if (selection.version.integrations === undefined) {
      throw new Error(`Registry release ${pluginId}@${selection.version.version} must declare dependencies and integrations.`);
    }
    await beforeChange?.(pluginId, selection.version.version);
    const prepared = await this.packageSource.prepare({
      source: registrySourceToInstallSource(selection.version),
      registryVersion: selection.version,
      trustLevel: registryTrustToInstallationTrust(selection.plugin.trust)
    });
    if (prepared.packageManifest.pluginId !== pluginId || prepared.packageManifest.version !== selection.version.version) {
      throw new Error('Registry release identity does not match the downloaded plugin package');
    }
    assertPluginPackageDeclaresRelationships(prepared.packageManifest);
    assertRegistryRelationshipsMatchPackage(selection.version, prepared.packageManifest);
    for (const declared of selection.version.dependencies.map(normalizePluginDependency)) {
      const dependency = workspaceDependency(declared, this.manifests.some(item => item.pluginId === managerId));
      if (dependency.optional) {
        continue;
      }
      const installed = await this.activeInstallation(dependency.pluginId);
      if (installed && satisfiesSemverRange(installed.version, dependency.versionRange)) {
        continue;
      }
      const dependencySelection = selectCompatibleRegistryVersion(indexes, dependency.pluginId);
      if (!dependencySelection) {
        throw new Error(`Plugin ${pluginId} requires missing dependency ${dependency.pluginId}@${dependency.versionRange}.`);
      }
      if (!satisfiesSemverRange(dependencySelection.version.version, dependency.versionRange)) {
        throw new Error(`Plugin ${pluginId} requires ${dependency.pluginId}@${dependency.versionRange}, but registry offers ${dependencySelection.version.version}.`);
      }
      await this.installFromRegistry(
        dependency.pluginId,
        dependencySelection.version.version,
        actorIdentityId,
        [...stack, pluginId],
        changedPluginIds, beforeChange
      );
    }

    await beforeChange?.(pluginId, selection.version.version);
    const result = await this.installPreparedPackage(prepared, actorIdentityId);
    changedPluginIds.add(result.pluginId);
    return result;
  }

  private async installPreparedPackage(prepared: PreparedPluginPackage, actorIdentityId?: string | undefined): Promise<PluginLifecycleSummary> {
    // Refuse before the package is imported. Registry retirement does not cover a local archive.
    assertCommunityAdminPredecessorNotInstallable(prepared.packageManifest.pluginId);
    // Every install and update an operator chooses must declare its own title and author.
    // Release adoption re-prepares already-installed packages through its own path.
    assertPluginPackageDeclaresIdentity(prepared.packageManifest);
    assertPluginPackageDeclaresRelationships(prepared.packageManifest);
    if (await this.removingInstallation(prepared.packageManifest.pluginId)) {
      throw new Error(`Plugin ${prepared.packageManifest.pluginId} is currently being removed and cannot be installed or updated.`);
    }
    const previous = await this.activeInstallation(prepared.packageManifest.pluginId);
    if (await needsWorkspaceCutover({ pluginId: prepared.packageManifest.pluginId, version: prepared.packageManifest.version,
      previousVersion: previous?.version, installed: async (pluginId) => Boolean(await this.activeInstallation(pluginId)) })) {
      throw new Error('Use the coordinated Workspace plugin cutover for this upgrade.');
    }
    if (previous && previous.version === prepared.packageManifest.version && previous.checksumSha256 &&
        previous.checksumSha256 !== prepared.checksumSha256 && previous.sourceKind !== 'DIRECTORY' && previous.sourceKind !== 'BUNDLED') {
      throw new Error(`Plugin ${prepared.packageManifest.pluginId}@${prepared.packageManifest.version} already names different immutable bytes; publish a new version`);
    }
    const runtimePlugin = await this.loadPreparedRuntimePlugin(prepared);
    if (runtimePlugin) {
      await this.runLifecycleHooks(runtimePlugin, prepared, previous);
    }
    const installation = await this.withPluginDataMigrationLock(
      prepared.packageManifest.pluginId,
      async (ledger) => {
        await assertRulesCommandOwner(ledger, prepared.packageManifest.pluginId, prepared.packageManifest.commands);
        const removing = await ledger.pluginInstallation.findFirst({
          where: {
            pluginId: prepared.packageManifest.pluginId,
            status: PluginInstallationStatus.REMOVING
          }
        });
        if (removing) {
          throw new Error(`Plugin ${prepared.packageManifest.pluginId} is currently being removed and cannot be installed or updated.`);
        }
        await ledger.pluginInstallation.updateMany({
          where: {
            pluginId: prepared.packageManifest.pluginId,
            status: PluginInstallationStatus.INSTALLED
          },
          data: {
            status: PluginInstallationStatus.REMOVED,
            removedAt: new Date()
          }
        });
        return await ledger.pluginInstallation.create({
          data: {
        pluginId: prepared.packageManifest.pluginId,
        version: prepared.packageManifest.version,
        status: PluginInstallationStatus.INSTALLED,
        sourceKind: prepared.sourceKind,
        sourceUri: prepared.sourceUri,
        installedPath: prepared.packageDir,
        packageName: prepared.packageName ?? null,
        checksumSha256: prepared.checksumSha256,
        trustLevel: prepared.trustLevel,
        manifestJson: toJsonInput({ ...packageManifestToStoredManifest(prepared.packageManifest), defaultMessages: runtimePlugin?.manifest.defaultMessages ?? {} }),
        packageManifestJson: toJsonInput(prepared.packageManifest),
        compatibilityJson: toJsonInput({
          coreApiVersion: PLUGIN_CORE_API_VERSION,
          coreApiRange: prepared.packageManifest.coreApiRange,
          compatible: isPackageCompatibleWithCore(prepared.packageManifest)
        }),
        dependencyJson: toJsonInput(prepared.packageManifest.dependencies),
            dataVersion: prepared.packageManifest.dataVersion ?? null
          }
        });
      },
      []
    );
    await this.upsertDefinitionFromPackage(prepared, runtimePlugin?.manifest.defaultMessages ?? {});
    await this.recordLifecycleAudit({
      actorIdentityId,
      action: previous ? 'plugin.updated' : 'plugin.installed',
      targetJson: {
        pluginId: installation.pluginId,
        previousVersion: previous?.version,
        version: installation.version,
        trustLevel: installation.trustLevel,
        sourceKind: installation.sourceKind
      }
    });
    return {
      pluginId: installation.pluginId,
      version: installation.version,
      status: installation.status,
      trustLevel: installation.trustLevel,
      sourceKind: installation.sourceKind
    };
  }

  private async loadPreparedRuntimePlugin(prepared: PreparedPluginPackage): Promise<BotPlugin | undefined> {
    if (!isTrustLevelLoadable(prepared.trustLevel, this.policy)) {
      return undefined;
    }
    if (!isPackageCompatibleWithCore(prepared.packageManifest)) {
      throw new Error(`Plugin ${prepared.packageManifest.pluginId} is not compatible with core API ${PLUGIN_CORE_API_VERSION}.`);
    }
    const entrypoint = await resolvePluginEntrypoint(prepared.packageDir, prepared.packageManifest.entrypoint);
    const moduleValue = await importPluginModule(entrypoint);
    const plugin = extractBotPlugin(moduleValue);
    validatePluginManifest(plugin.manifest);
    assertRuntimeManifestMatchesPackage(plugin.manifest, prepared.packageManifest);
    assertPluginOperatorConsoleRuntimeCoverage({
      pluginId: prepared.packageManifest.pluginId,
      actualConfigDefaults: plugin.manifest.configSchema.parse({}),
      metadata: prepared.packageManifest.operatorConsole
    });
    return plugin;
  }

  private async runLifecycleHooks(
    plugin: BotPlugin,
    prepared: PreparedPluginPackage,
    previous: PluginInstallation | undefined
  ): Promise<void> {
    const pluginId = prepared.packageManifest.pluginId;
    const outcome = await this.withPluginDataMigrationLock(pluginId, async (ledger) => {
      const fromDataVersion = await this.latestAppliedDataVersion(pluginId, ledger);
      await this.migrateDeclaredDatabases(plugin, prepared);
      const context = this.lifecycleContext(
        plugin,
        prepared,
        previous,
        fromDataVersion,
        false
      );
      try {
        if (previous) {
          await plugin.lifecycle?.onUpdate?.(context);
        } else {
          await plugin.lifecycle?.onInstall?.(context);
        }
        return await this.runDataMigrationLocked(
          ledger,
          prepared,
          fromDataVersion,
          async () => plugin.lifecycle?.migrateData?.(context)
        );
      } finally {
        context.databases?.closeAll();
      }
    });
    if (outcome.status === 'failed') {
      throw outcome.error;
    }
  }

  private async migrateDeclaredDatabases(plugin: BotPlugin, prepared: PreparedPluginPackage): Promise<void> {
    const declarations = plugin.manifest.databases ?? [];
    if (declarations.length === 0) {
      return;
    }
    const home = this.dataHomeFor(plugin);
    await migratePluginDatabases({
      rootDir: home.rootDir,
      whatsAppAccountId: home.owner,
      pluginId: prepared.packageManifest.pluginId,
      declarations,
      packageDir: prepared.packageDir,
      logger: defaultLogger.child({ pluginId: plugin.manifest.pluginId })
    });
  }

  private async runDataMigration(
    prepared: PreparedPluginPackage,
    migrateData: (fromDataVersion: string | undefined) => Promise<void | undefined>
  ): Promise<void> {
    const toDataVersion = prepared.packageManifest.dataVersion;
    if (!toDataVersion) {
      return;
    }
    const pluginId = prepared.packageManifest.pluginId;
    const outcome = await this.withPluginDataMigrationLock(pluginId, async (ledger) => {
      const fromDataVersion = await this.latestAppliedDataVersion(pluginId, ledger);
      return await this.runDataMigrationLocked(
        ledger,
        prepared,
        fromDataVersion,
        async () => migrateData(fromDataVersion)
      );
    });
    if (outcome.status === 'failed') {
      throw outcome.error;
    }
  }

  private async runDataMigrationLocked(
    ledger: PrismaClient,
    prepared: PreparedPluginPackage,
    fromDataVersion: string | undefined,
    migrateData: () => Promise<void | undefined>
  ): Promise<{ status: 'applied' } | { status: 'failed'; error: unknown }> {
    const toDataVersion = prepared.packageManifest.dataVersion;
    if (!toDataVersion) {
      return { status: 'applied' };
    }
    const pluginId = prepared.packageManifest.pluginId;
    const existing = await ledger.pluginDataMigration.findUnique({
      where: {
        whatsAppAccountId_pluginId_toDataVersion: {
          whatsAppAccountId: this.whatsAppAccountId,
          pluginId,
          toDataVersion
        }
      }
    });
    if (existing?.status === PluginMigrationStatus.APPLIED) {
      return { status: 'applied' };
    }
    await ledger.pluginDataMigration.upsert({
      where: {
        whatsAppAccountId_pluginId_toDataVersion: {
          whatsAppAccountId: this.whatsAppAccountId,
          pluginId,
          toDataVersion
        },
      },
      create: {
        whatsAppAccountId: this.whatsAppAccountId,
        pluginId,
        fromDataVersion: fromDataVersion ?? null,
        toDataVersion,
        status: PluginMigrationStatus.RUNNING,
        startedAt: new Date()
      },
      update: {
        fromDataVersion: fromDataVersion ?? null,
        status: PluginMigrationStatus.RUNNING,
        error: null,
        startedAt: new Date()
      }
    });
    try {
      await migrateData();
      await ledger.pluginDataMigration.update({
        where: {
          whatsAppAccountId_pluginId_toDataVersion: {
            whatsAppAccountId: this.whatsAppAccountId,
            pluginId,
            toDataVersion
          },
        },
        data: {
          status: PluginMigrationStatus.APPLIED,
          error: null,
          appliedAt: new Date()
        }
      });
      return { status: 'applied' };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await ledger.pluginDataMigration.update({
        where: {
          whatsAppAccountId_pluginId_toDataVersion: {
            whatsAppAccountId: this.whatsAppAccountId,
            pluginId,
            toDataVersion
          },
        },
        data: {
          status: PluginMigrationStatus.FAILED,
          error: reason
        }
      });
      return { status: 'failed', error };
    }
  }

  private async withPluginDataMigrationLock<T>(
    pluginId: string,
    operation: (ledger: PrismaClient) => Promise<T>,
    whatsAppAccountIds: readonly string[] = [this.whatsAppAccountId]
  ): Promise<T> {
    const lifecycleLockKey = `plugin-data-lifecycle:${pluginId}`;
    const sortedAccountIds = unique([...whatsAppAccountIds]).sort();
    const accountLifecycleLockKeys = sortedAccountIds
      .map((whatsAppAccountId) => `account-plugin-lifecycle:${whatsAppAccountId}`);
    const accountLockKeys = sortedAccountIds
      .map((whatsAppAccountId) => `plugin-data-migration:${whatsAppAccountId}:${pluginId}`);
    return await this.db.$transaction(async (ledger) => {
      await ledger.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lifecycleLockKey}, 8357291::bigint))`
      );
      for (const accountLifecycleLockKey of accountLifecycleLockKeys) {
        await ledger.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${accountLifecycleLockKey}, 8357291::bigint))`
        );
      }
      for (const accountLockKey of accountLockKeys) {
        await ledger.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${accountLockKey}, 8357291::bigint))`
        );
      }
      return await operation(ledger as PrismaClient);
    }, { maxWait: 10_000, timeout: 120_000 });
  }

  private lifecycleContext(
    plugin: BotPlugin,
    prepared: PreparedPluginPackage,
    previous: PluginInstallation | undefined,
    fromDataVersion: string | undefined,
    hasPlatformLifecycleAuthority: boolean,
    whatsAppAccountId: string = this.whatsAppAccountId,
    lifecycleOperationId?: string | undefined
  ): PluginLifecycleContext {
    return {
      pluginId: prepared.packageManifest.pluginId,
      whatsAppAccountId,
      ...(lifecycleOperationId ? { lifecycleOperationId } : {}),
      ...(previous?.version ? { fromVersion: previous.version } : {}),
      toVersion: prepared.packageManifest.version,
      migrateConfiguration: pluginConfigurationMigrator(this.db, prepared.packageManifest.pluginId, whatsAppAccountId),
      ...(fromDataVersion ? { fromDataVersion } : {}),
      ...(prepared.packageManifest.dataVersion ? { toDataVersion: prepared.packageManifest.dataVersion } : {}),
      logger: defaultLogger.child({ pluginId: plugin.manifest.pluginId }),
      pluginDataStore: new PrismaPluginDataStore(prepared.packageManifest.pluginId, this.db, {
        whatsAppAccountId
      }),
      ...((plugin.manifest.databases ?? []).length > 0 ? {
        databases: createPluginDatabaseRegistry({
          rootDir: this.dataHomeFor(plugin, whatsAppAccountId).rootDir,
          whatsAppAccountId: this.dataHomeFor(plugin, whatsAppAccountId).owner,
          pluginId: prepared.packageManifest.pluginId,
          declarations: plugin.manifest.databases ?? [],
          logger: defaultLogger.child({ pluginId: plugin.manifest.pluginId })
        })
      } : {}),
      ...(hasPlatformLifecycleAuthority ? {
        resolvePersistedIdentityId: async (wid: string) => {
          const identity = await this.identityAddresses.findByWid(wid);
          if (!identity) {
            throw new Error(`Authoritative persisted identity is unavailable for WhatsApp address ${wid}.`);
          }
          return identity.id;
        }
      } : {})
    };
  }

  private async latestAppliedDataVersion(
    pluginId: string,
    db: PrismaClient = this.db,
    whatsAppAccountId: string = this.whatsAppAccountId
  ): Promise<string | undefined> {
    const applied = await db.pluginDataMigration.findMany({
      where: {
        whatsAppAccountId,
        pluginId,
        status: PluginMigrationStatus.APPLIED
      }
    });
    return applied
      .sort((left, right) => (right.appliedAt?.getTime() ?? 0) - (left.appliedAt?.getTime() ?? 0))[0]
      ?.toDataVersion;
  }

  private async markPreviousInstallationsRemoved(pluginId: string): Promise<void> {
    await this.db.pluginInstallation.updateMany({
      where: { pluginId, status: PluginInstallationStatus.INSTALLED },
      data: {
        status: PluginInstallationStatus.REMOVED,
        removedAt: new Date()
      }
    });
  }

  private async upsertDefinitionFromPackage(prepared: PreparedPluginPackage, messages: PluginManifest['defaultMessages'] = {}): Promise<void> {
    const manifest = prepared.packageManifest;
    await this.db.pluginDefinition.upsert({
      where: { pluginId_version: { pluginId: manifest.pluginId, version: manifest.version } },
      create: {
        pluginId: manifest.pluginId,
        version: manifest.version,
        name: manifest.name,
        description: manifest.description,
        manifestJson: toJsonInput({ ...packageManifestToStoredManifest(manifest), defaultMessages: messages }),
        compatibilityJson: toJsonInput({
          coreApiVersion: PLUGIN_CORE_API_VERSION,
          coreApiRange: manifest.coreApiRange
        }),
        dependencyJson: toJsonInput(manifest.dependencies),
        checksumSha256: prepared.checksumSha256,
      },
      update: {
        name: manifest.name,
        description: manifest.description,
        manifestJson: toJsonInput({ ...packageManifestToStoredManifest(manifest), defaultMessages: messages }),
        compatibilityJson: toJsonInput({
          coreApiVersion: PLUGIN_CORE_API_VERSION,
          coreApiRange: manifest.coreApiRange
        }),
        dependencyJson: toJsonInput(manifest.dependencies),
        checksumSha256: prepared.checksumSha256,
      }
    });
    await this.syncPermissionActions(
      pluginPermissionActions(manifest),
      (action) => `Allows ${action} for ${manifest.pluginId}.`
    );
    await this.syncPluginRoles(manifest.pluginId, manifest.roles, messages);
  }

  private async getRegistryIndexes(): Promise<PluginRegistryIndex[]> {
    if (this.registryIndexes) {
      return this.registryIndexes;
    }
    this.registryIndexes = await loadPluginRegistryIndexes(this.options.registryIndexPaths ?? []);
    return this.registryIndexes;
  }

  private async installedPluginMap(): Promise<Map<string, PluginInstallation>> {
    if (!this.hasInstallationModel()) {
      return new Map();
    }
    const installations = await this.db.pluginInstallation.findMany({
      where: { status: PluginInstallationStatus.INSTALLED },
      orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
    });
    const byId = new Map<string, PluginInstallation>();
    for (const installation of installations) {
      if (!byId.has(installation.pluginId)) {
        byId.set(installation.pluginId, installation);
      }
    }
    return byId;
  }

  private databaseDeclarationsFor(pluginId: string, installation?: PluginInstallation | undefined): PluginDatabaseManifest[] {
    const manifest = this.getManifest(pluginId);
    if (manifest) {
      return manifest.databases ?? [];
    }
    if (installation) {
      const packageManifest = pluginPackageManifestSchema.safeParse(installation.packageManifestJson);
      if (packageManifest.success) {
        return packageManifest.data.databases;
      }
    }
    return [];
  }

  /** Where the plugin's databases live for an account: the crew's folder for a crew-shared plugin of this bot. */
  private dataHomeFor(plugin: Pick<BotPlugin, 'crewSharedData'> | undefined, whatsAppAccountId: string = this.whatsAppAccountId): PluginDataHome {
    return this.crewDataHome && plugin?.crewSharedData === true && whatsAppAccountId === this.whatsAppAccountId
      ? this.crewDataHome
      : { rootDir: this.pluginDatabaseDir, owner: whatsAppAccountId };
  }

  private async purgeDatabaseFiles(
    pluginId: string,
    declarations: readonly PluginDatabaseManifest[],
    whatsAppAccountIds: readonly string[]
  ): Promise<{ filesRemoved: number; bytesRemoved: number }> {
    let filesRemoved = 0;
    let bytesRemoved = 0;
    // With crew-shared data, this bot's set lives in the crew's folder (and goes with the plugin's data like the rest).
    const homes = whatsAppAccountIds.map((whatsAppAccountId) => this.dataHomeFor(this.runtimePluginSources.get(pluginId)?.plugin, whatsAppAccountId));
    for (const home of homes) {
      for (const declaration of declarations) {
        for (const filePath of pluginDatabaseFilePaths(home.rootDir, home.owner, pluginId, declaration)) {
          const details = await fileSummary(filePath);
          if (!details.exists) {
            continue;
          }
          await rm(filePath, { force: true });
          filesRemoved += 1;
          bytesRemoved += details.sizeBytes;
        }
      }
    }
    return { filesRemoved, bytesRemoved };
  }

  private async beginRemoval(
    installation: PluginInstallation,
    input: {
      purgeData: boolean;
      force: boolean;
      disabledPlugins: string[];
    }
  ): Promise<PluginRemovalState> {
    const accountIds = await this.pluginLifecycleAccountIds();
    return await this.withPluginDataMigrationLock(installation.pluginId, async (ledger) => {
      const lockedAccounts = accountIds.length > 0
        ? await ledger.$queryRaw<Array<{ id: string }>>(
            Prisma.sql`SELECT "id" FROM "WhatsAppAccount" WHERE "id" IN (${Prisma.join(accountIds)}) ORDER BY "id" FOR UPDATE`
          )
        : [];
      const lockedIds = new Set(lockedAccounts.map((account) => account.id));
      const missingAccountId = accountIds.find((accountId) => !lockedIds.has(accountId));
      if (missingAccountId) {
        throw new Error(`WhatsApp account ${missingAccountId} disappeared while plugin removal was being prepared.`);
      }
      const current = await ledger.pluginInstallation.findUnique({ where: { id: installation.id } });
      if (!current || current.status !== PluginInstallationStatus.INSTALLED) {
        throw new Error(`Plugin ${installation.pluginId} is no longer available to begin removal.`);
      }
      const packageManifest = pluginPackageManifestSchema.parse(current.packageManifestJson);
      const requiresOwnedDataAcks = input.purgeData && ownsPluginDataResource(
        packageManifest.ownedData,
        'transport.poll-history'
      );
      const [activations, registeredProcesses] = await Promise.all([
        ledger.pluginRuntimeActivation.findMany({
          orderBy: [{ consumerKind: 'asc' }, { consumerKey: 'asc' }]
        }),
        ledger.pluginRuntimeDrainAck.findMany({
          where: { stoppedAt: null },
          orderBy: [{ consumerKind: 'asc' }, { consumerKey: 'asc' }, { startedAt: 'asc' }]
        })
      ]);
      // A non-purge removal only needs to drain consumers that actually exist.
      // Owner-data purge requires each account runtime to prove its provider
      // identity and write an account-local cleanup acknowledgement.
      assertRemovalConsumersCanBeSnapshotted(
        activations,
        requiresOwnedDataAcks ? accountIds : []
      );
      const state: PluginRemovalState = {
        schemaVersion: 1,
        generation: randomUUID(),
        requestedAt: new Date().toISOString(),
        purgeData: input.purgeData,
        requiresOwnedDataAcks,
        force: input.force,
        disabledPlugins: [...input.disabledPlugins],
        accountIds: [...accountIds],
        abandonedConsumers: [],
        cleanup: { state: 'pending' },
        consumers: registeredProcesses.map((process) => ({
          consumerKey: process.consumerKey,
          consumerKind: process.consumerKind,
          processInstanceId: process.processInstanceId,
          runtimeBindingId: process.runtimeBindingId,
          whatsAppAccountId: process.whatsAppAccountId
        }))
      };
      if (input.force) {
        await ledger.pluginInstance.updateMany({
          where: { pluginId: { in: input.disabledPlugins }, enabled: true },
          data: { enabled: false }
        });
      }
      await ledger.pluginInstallation.update({
        where: { id: installation.id },
        data: {
          status: PluginInstallationStatus.REMOVING,
          removalStateJson: toJsonInput(state),
          removedAt: null
        }
      });
      return state;
    }, accountIds);
  }

  private async persistRemovalTarget(
    installation: PluginInstallation,
    removal: PluginRemovalState,
    actorIdentityId?: string | undefined
  ): Promise<{
    removal: PluginRemovalState;
    runtimeActivation: PluginRuntimeActivationRequestResult;
  }> {
    const runtimeActivation = await this.requestRuntimeActivation(
      'plugin.remove',
      removal.disabledPlugins,
      actorIdentityId,
      true
    );
    if (!runtimeActivation) {
      throw new Error('Plugin runtime activation requester is not configured.');
    }
    const desired = await this.db.pluginRuntimeRevision.findUnique({
      where: { id: GLOBAL_PLUGIN_RUNTIME_REVISION_ID }
    });
    if (!desired || desired.revision < runtimeActivation.desiredRevision) {
      throw new Error(`Plugin removal revision ${runtimeActivation.desiredRevision} was not durably persisted.`);
    }
    const targetedRemoval: PluginRemovalState = {
      ...removal,
      target: {
        revision: desired.revision,
        fingerprint: desired.desiredFingerprint
      }
    };
    await this.withPluginDataMigrationLock(installation.pluginId, async (ledger) => {
      const current = await ledger.pluginInstallation.findUnique({ where: { id: installation.id } });
      if (!current || current.status !== PluginInstallationStatus.REMOVING) {
        throw new Error(`Plugin ${installation.pluginId} left REMOVING before its target revision was persisted.`);
      }
      const currentRemoval = pluginRemovalStateSchema.parse(current.removalStateJson);
      if (currentRemoval.generation !== removal.generation) {
        throw new Error(`Plugin ${installation.pluginId} removal generation changed unexpectedly.`);
      }
      await ledger.pluginInstallation.update({
        where: { id: installation.id },
        data: { removalStateJson: toJsonInput(targetedRemoval) }
      });
    }, removal.accountIds);
    return { removal: targetedRemoval, runtimeActivation };
  }

  private async resumeRemoval(
    installation: PluginInstallation,
    actorIdentityId?: string | undefined
  ): Promise<PluginRemoveResult> {
    let removal = pluginRemovalStateSchema.parse(installation.removalStateJson);
    let runtimeActivation: PluginRuntimeActivationRequestResult | undefined;
    if (!removal.target) {
      const targeted = await this.persistRemovalTarget(installation, removal, actorIdentityId);
      removal = targeted.removal;
      runtimeActivation = targeted.runtimeActivation;
      return {
        kind: 'removing',
        pluginId: installation.pluginId,
        removalGeneration: removal.generation,
        pendingConsumers: removal.consumers.map((consumer) => ({
          consumerKey: consumer.consumerKey,
          expectedProcessInstanceId: consumer.processInstanceId,
          observedProcessInstanceId: consumer.processInstanceId,
          detail: 'Awaiting the snapshotted runtime consumer drain acknowledgement.'
        })),
        pendingAccounts: removal.requiresOwnedDataAcks
          ? removal.accountIds.map((whatsAppAccountId) => ({
              whatsAppAccountId,
              detail: 'Awaiting account-local plugin-owned data cleanup acknowledgement.'
            }))
          : [],
        runtimeActivation
      };
    }
    let quiescence: PluginRemovalQuiescenceResult;
    try {
      quiescence = await this.options.coordinatePluginRemoval!({
        pluginInstallationId: installation.id,
        state: removal
      });
    } catch (error) {
      const completed = await this.completedRemovalCleanup(installation.id, removal.generation);
      if (completed) {
        return this.removedResult(installation.pluginId, removal, completed);
      }
      throw error;
    }
    if (quiescence.kind === 'pending') {
      return {
        kind: 'removing',
        pluginId: installation.pluginId,
        removalGeneration: removal.generation,
        pendingConsumers: quiescence.consumers,
        pendingAccounts: quiescence.accounts
      };
    }
    const finalized = await this.withPluginDataMigrationLock(installation.pluginId, async (ledger) => {
      const current = await ledger.pluginInstallation.findUnique({ where: { id: installation.id } });
      if (!current) {
        throw new Error(`Plugin ${installation.pluginId} disappeared before cleanup completed.`);
      }
      const currentRemoval = pluginRemovalStateSchema.parse(current.removalStateJson);
      if (currentRemoval.generation !== removal.generation) {
        throw new Error(`Plugin ${installation.pluginId} removal generation changed unexpectedly.`);
      }
      if (current.status === PluginInstallationStatus.REMOVED) {
        if (currentRemoval.cleanup.state !== 'completed') {
          throw new Error(`Plugin ${installation.pluginId} was removed without a completed cleanup record.`);
        }
        return {
          filesRemoved: currentRemoval.cleanup.purgedDatabaseFiles,
          bytesRemoved: currentRemoval.cleanup.purgedDatabaseBytes,
          didFinalize: false as const
        };
      }
      if (current.status !== PluginInstallationStatus.REMOVING) {
        throw new Error(`Plugin ${installation.pluginId} left REMOVING before cleanup completed.`);
      }
      const purge = await this.runRemovalCleanupLocked(
        ledger,
        current,
        currentRemoval
      );
      const completedRemoval: PluginRemovalState = {
        ...currentRemoval,
        cleanup: {
          state: 'completed',
          completedAt: new Date().toISOString(),
          purgedDatabaseFiles: purge.filesRemoved,
          purgedDatabaseBytes: purge.bytesRemoved
        }
      };
      const removedRoles = await this.syncPluginRolesLocked(ledger, installation.pluginId, [], {});
      await ledger.pluginInstallation.update({
        where: { id: installation.id },
        data: {
          status: PluginInstallationStatus.REMOVED,
          removedAt: new Date(),
          removalStateJson: toJsonInput(completedRemoval)
        }
      });
      return { ...purge, didFinalize: true as const, removedRoles };
    }, removal.accountIds);
    if (finalized.didFinalize) {
      for (const item of finalized.removedRoles) await this.audit.record({
        action: 'plugin.role.removed',
        targetJson: { pluginId: installation.pluginId, roleName: item.name, assignmentsRemoved: item.assignmentsRemoved }
      });
      await this.recordLifecycleAudit({
        actorIdentityId,
        action: 'plugin.removed',
        targetJson: {
          pluginId: installation.pluginId,
          version: installation.version,
          removalGeneration: removal.generation,
          force: removal.force,
          purgeData: removal.purgeData,
          disabledPlugins: removal.disabledPlugins,
          purgedDatabaseFiles: finalized.filesRemoved,
          purgedDatabaseBytes: finalized.bytesRemoved
        }
      });
    }
    return this.removedResult(installation.pluginId, removal, finalized);
  }

  private async runRemovalCleanupLocked(
    ledger: PrismaClient,
    installation: PluginInstallation,
    removal: PluginRemovalState
  ): Promise<{ filesRemoved: number; bytesRemoved: number }> {
    const pluginId = installation.pluginId;
    const runtimeSource = this.runtimePluginSources.get(pluginId);
    if (!runtimeSource?.plugin.lifecycle?.onRemove && !removal.purgeData) {
      return { filesRemoved: 0, bytesRemoved: 0 };
    }
    const packageManifest = pluginPackageManifestSchema.parse(installation.packageManifestJson);
    if (runtimeSource?.plugin.lifecycle?.onRemove) {
      assertRuntimeManifestMatchesPackage(runtimeSource.plugin.manifest, packageManifest);
      const prepared: PreparedPluginPackage = {
        packageDir: runtimeSource.packageDir,
        packageManifest,
        checksumSha256: installation.checksumSha256 ?? `source-backed:${pluginId}`,
        sourceKind: installation.sourceKind,
        sourceUri: installation.sourceUri ?? runtimeSource.packageDir,
        trustLevel: installation.trustLevel
      };
      for (const whatsAppAccountId of removal.accountIds) {
        const context = this.lifecycleContext(
          runtimeSource.plugin,
          prepared,
          installation,
          await this.latestAppliedDataVersion(pluginId, ledger, whatsAppAccountId),
          runtimeSource.lifecycleAuthority === 'platform',
          whatsAppAccountId,
          removal.generation
        );
        try {
          await runtimeSource.plugin.lifecycle.onRemove(context);
        } finally {
          context.databases?.closeAll();
        }
      }
    }
    if (!removal.purgeData) {
      return { filesRemoved: 0, bytesRemoved: 0 };
    }
    return await this.purgeDatabaseFiles(
      pluginId,
      this.databaseDeclarationsFor(pluginId, installation),
      removal.accountIds
    );
  }

  private async completedRemovalCleanup(
    installationId: string,
    generation: string
  ): Promise<{ filesRemoved: number; bytesRemoved: number } | undefined> {
    const current = await this.db.pluginInstallation.findUnique({ where: { id: installationId } });
    if (!current || current.status !== PluginInstallationStatus.REMOVED) {
      return undefined;
    }
    const removal = pluginRemovalStateSchema.parse(current.removalStateJson);
    if (removal.generation !== generation || removal.cleanup.state !== 'completed') {
      return undefined;
    }
    return {
      filesRemoved: removal.cleanup.purgedDatabaseFiles,
      bytesRemoved: removal.cleanup.purgedDatabaseBytes
    };
  }

  private removedResult(
    pluginId: string,
    removal: PluginRemovalState,
    cleanup: { filesRemoved: number; bytesRemoved: number }
  ): PluginRemoveResult {
    return {
      kind: 'removed',
      pluginId,
      disabledPlugins: removal.force ? removal.disabledPlugins : [],
      purgedDatabaseFiles: cleanup.filesRemoved,
      purgedDatabaseBytes: cleanup.bytesRemoved
    };
  }

  private async pluginLifecycleAccountIds(): Promise<string[]> {
    const accountModel = (this.db as PrismaClient & {
      whatsAppAccount?: {
        findMany(input: { select: { id: true } }): Promise<Array<{ id: string }>>;
      } | undefined;
    }).whatsAppAccount;
    const accountIds = accountModel
      ? (await accountModel.findMany({ select: { id: true } })).map((account) => account.id)
      : [];
    if (accountIds.length > 0) {
      return unique(accountIds).sort();
    }
    return this.explicitWhatsAppAccountId && this.explicitWhatsAppAccountId !== DEFAULT_WHATSAPP_ACCOUNT_ID
      ? [this.explicitWhatsAppAccountId]
      : [];
  }

  private async activeInstallation(pluginId: string): Promise<PluginInstallation | undefined> {
    if (!this.hasInstallationModel()) {
      return undefined;
    }
    return (await this.db.pluginInstallation.findFirst({
      where: { pluginId, status: PluginInstallationStatus.INSTALLED },
      orderBy: [{ installedAt: 'desc' }]
    })) ?? undefined;
  }

  private async removingInstallation(pluginId: string): Promise<PluginInstallation | undefined> {
    if (!this.hasInstallationModel()) {
      return undefined;
    }
    return (await this.db.pluginInstallation.findFirst({
      where: { pluginId, status: PluginInstallationStatus.REMOVING },
      orderBy: [{ installedAt: 'desc' }]
    })) ?? undefined;
  }

  private async removableInstallation(pluginId: string): Promise<PluginInstallation | undefined> {
    if (!this.hasInstallationModel()) {
      return undefined;
    }
    return (await this.db.pluginInstallation.findFirst({
      where: {
        pluginId,
        status: { in: [PluginInstallationStatus.INSTALLED, PluginInstallationStatus.REMOVING] }
      },
      orderBy: [{ installedAt: 'desc' }]
    })) ?? undefined;
  }

  private hasInstallationModel(): boolean {
    return Boolean((this.db as PrismaClient & { pluginInstallation?: unknown }).pluginInstallation);
  }

  private async assertScopeBelongsToInstance(scopeId: string): Promise<void> {
    if (!(await this.scopeBelongsToInstance(scopeId))) {
      throw unknownPluginScope(scopeId);
    }
  }

  private async scopeBelongsToInstance(scopeId: string): Promise<boolean> {
    const scope = await this.findScopeById(scopeId);
    return Boolean(scope);
  }

  private async findScopeById(scopeId: string): Promise<Pick<BotProfile, 'id' | 'parentScopeId'> | null> {
    if ((await this.profilesMode()).v2) {
      // Bot Profiles v2: profiles are a library every bot may use.
      return this.db.botProfile.findUnique({ where: { id: scopeId }, select: { id: true, parentScopeId: true } });
    }
    const scopeModel = this.db.botProfile as PrismaClient['botProfile'] & {
      findFirst?: PrismaClient['botProfile']['findFirst'];
      findUnique?: PrismaClient['botProfile']['findUnique'];
    };
    if (scopeModel.findFirst) {
      const scope = await scopeModel.findFirst({
        where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId },
        select: { id: true, parentScopeId: true, whatsAppAccountId: true }
      });
      if (scope) {
        return scope;
      }
    }
    if (!scopeModel.findUnique) {
      return null;
    }
    const scope = await scopeModel.findUnique({
      where: { id: scopeId },
      select: { id: true, parentScopeId: true, whatsAppAccountId: true }
    });
    if (!scope) {
      return null;
    }
    const scoped = scope as Pick<BotProfile, 'id' | 'parentScopeId'> & { whatsAppAccountId?: string | null | undefined };
    return !scoped.whatsAppAccountId || scoped.whatsAppAccountId === this.whatsAppAccountId
      ? scoped
      : null;
  }

  private async assertPluginCanEnable(pluginId: string, scopeId: string): Promise<void> {
    if (!this.hasInstallationModel()) {
      return;
    }
    const installation = await this.activeInstallation(pluginId);
    if (!installation) {
      throw new Error(`Plugin ${pluginId} is not installed.`);
    }
    if (!this.installationCompatible(installation)) {
      throw new Error(`Plugin ${pluginId}@${installation.version} is not compatible with core API ${PLUGIN_CORE_API_VERSION}.`);
    }
    if (!isTrustLevelLoadable(installation.trustLevel, this.policy)) {
      throw new Error(`Plugin ${pluginId}@${installation.version} is not trusted enough to load.`);
    }
    const dependencies = dependenciesFromInstallation(installation);
    for (const declared of dependencies.map(normalizePluginDependency)) {
      const dependency = workspaceDependency(declared, this.manifests.some(item => item.pluginId === managerId));
      if (dependency.optional) {
        continue;
      }
      const dependencyInstallation = await this.activeInstallation(dependency.pluginId);
      if (!dependencyInstallation || !satisfiesSemverRange(dependencyInstallation.version, dependency.versionRange)) {
        throw new Error(`Plugin ${pluginId} requires ${dependency.pluginId}@${dependency.versionRange}.`);
      }
      if (!this.installationCompatible(dependencyInstallation) || !isTrustLevelLoadable(dependencyInstallation.trustLevel, this.policy)) {
        throw new Error(`Plugin ${pluginId} dependency ${dependency.pluginId} is not compatible or trusted.`);
      }
      if (!(await this.isEnabled(dependency.pluginId, scopeId))) {
        throw new Error(`Plugin ${pluginId} dependency ${dependency.pluginId} must be enabled in the Bot Profile that covers this conversation.`);
      }
    }
  }

  private async dependencyStatus(pluginId: string, scopeId: string): Promise<string> {
    const installation = await this.activeInstallation(pluginId);
    const dependencies = installation ? dependenciesFromInstallation(installation) : this.getManifest(pluginId)?.dependencies ?? [];
    if (dependencies.length === 0) {
      return 'none';
    }
    const parts: string[] = [];
    for (const declared of dependencies.map(normalizePluginDependency)) {
      const dependency = workspaceDependency(declared, this.manifests.some(item => item.pluginId === managerId));
      const installed = await this.activeInstallation(dependency.pluginId);
      const enabled = await this.isEnabled(dependency.pluginId, scopeId);
      parts.push([
        `${dependency.pluginId}@${dependency.versionRange}`,
        dependency.optional ? 'optional' : 'required',
        `installed=${Boolean(installed && satisfiesSemverRange(installed.version, dependency.versionRange))}`,
        `enabled=${enabled}`
      ].join(':'));
    }
    return parts.join(',');
  }

  private async requiredDependents(pluginId: string): Promise<string[]> {
    const installed = await this.installedPluginMap();
    const dependents: string[] = [];
    for (const installation of installed.values()) {
      if (installation.pluginId === pluginId) {
        continue;
      }
      const required = dependenciesFromInstallation(installation)
        .map(normalizePluginDependency)
        .some((dependency) => !dependency.optional && workspaceDependency(dependency, pluginId === managerId).pluginId === pluginId);
      if (required) {
        dependents.push(installation.pluginId);
      }
    }
    return dependents.sort();
  }

  private installationCompatible(installation: PluginInstallation): boolean {
    return satisfiesSemverRange(PLUGIN_CORE_API_VERSION, this.installationCoreRange(installation));
  }

  private installationCoreRange(installation: PluginInstallation): string {
    const packageManifest = pluginPackageManifestSchema.safeParse(installation.packageManifestJson);
    if (packageManifest.success) {
      return packageManifest.data.coreApiRange;
    }
    const compatibility = asConfigRecord(installation.compatibilityJson);
    return typeof compatibility.coreApiRange === 'string' ? compatibility.coreApiRange : '*';
  }

  private async syncSourceBackedInstallation(manifest: PluginManifest): Promise<void> {
    if (!this.hasInstallationModel()) {
      return;
    }
    if (await this.removingInstallation(manifest.pluginId)) {
      return;
    }
    const existing = await this.activeInstallation(manifest.pluginId);
    const packageManifest = await packageManifestForBundledSync(manifest, existing);
    const dataVersion = await this.syncedSourceBackedDataVersion(manifest, packageManifest, existing);
    await this.withPluginDataMigrationLock(manifest.pluginId, async (ledger) => {
      const removing = await ledger.pluginInstallation.findFirst({
        where: { pluginId: manifest.pluginId, status: PluginInstallationStatus.REMOVING }
      });
      if (removing) {
        return;
      }
      const current = await ledger.pluginInstallation.findFirst({
        where: { pluginId: manifest.pluginId, status: PluginInstallationStatus.INSTALLED },
        orderBy: [{ installedAt: 'desc' }]
      });
      if (current) {
        if (current.sourceKind === 'BUNDLED' || isOfficialCatalogDirectoryInstallation(current)) {
          await ledger.pluginInstallation.update({
            where: { id: current.id },
            data: {
              version: packageManifest.version,
              checksumSha256: manifest.package?.checksumSha256 ?? null,
              manifestJson: toJsonInput({ ...packageManifestToStoredManifest(packageManifest), defaultMessages: manifest.defaultMessages }),
              packageManifestJson: toJsonInput(packageManifest),
              compatibilityJson: toJsonInput({ coreApiVersion: PLUGIN_CORE_API_VERSION, coreApiRange: packageManifest.coreApiRange, compatible: true }),
              dependencyJson: toJsonInput(packageManifest.dependencies),
              dataVersion
            }
          });
        }
        return;
      }
      await ledger.pluginInstallation.create({
        data: {
          pluginId: manifest.pluginId,
          version: manifest.version,
          status: PluginInstallationStatus.INSTALLED,
          sourceKind: 'BUNDLED',
          sourceUri: null,
          installedPath: null,
          packageName: null,
          checksumSha256: manifest.package?.checksumSha256 ?? null,
          trustLevel: 'OFFICIAL',
          manifestJson: toJsonInput({ ...packageManifestToStoredManifest(packageManifest), defaultMessages: manifest.defaultMessages }),
          packageManifestJson: toJsonInput(packageManifest),
          compatibilityJson: toJsonInput({ coreApiVersion: PLUGIN_CORE_API_VERSION, coreApiRange: packageManifest.coreApiRange, compatible: true }),
          dependencyJson: toJsonInput(packageManifest.dependencies),
          dataVersion
        }
      });
    }, []);
  }

  private async syncedSourceBackedDataVersion(
    manifest: PluginManifest,
    packageManifest: PluginPackageManifest,
    existing: PluginInstallation | undefined
  ): Promise<string | null> {
    const toDataVersion = packageManifest.dataVersion;
    if (!toDataVersion) {
      return null;
    }
    if (!this.options.runSourceBackedDataMigrations) {
      return existing?.dataVersion ?? null;
    }
    await this.runSourceBackedDataMigration(manifest, packageManifest, existing);
    return toDataVersion;
  }

  private async runSourceBackedDataMigration(
    manifest: PluginManifest,
    packageManifest: PluginPackageManifest,
    existing: PluginInstallation | undefined
  ): Promise<void> {
    const toDataVersion = packageManifest.dataVersion;
    if (!toDataVersion) {
      return;
    }
    const applied = await this.db.pluginDataMigration.findUnique({
      where: {
        whatsAppAccountId_pluginId_toDataVersion: {
          whatsAppAccountId: this.whatsAppAccountId,
          pluginId: manifest.pluginId,
          toDataVersion
        }
      }
    });
    if (applied?.status === PluginMigrationStatus.APPLIED) {
      return;
    }
    const source = this.runtimePluginSources.get(manifest.pluginId);
    if (!source) {
      throw new Error(
        `Source-backed plugin ${manifest.pluginId}@${manifest.version} requires data migration ${toDataVersion}, but its runtime lifecycle source is unavailable.`
      );
    }
    assertRuntimeManifestMatchesPackage(source.plugin.manifest, packageManifest);
    const prepared: PreparedPluginPackage = {
      packageDir: source.packageDir,
      packageManifest,
      checksumSha256: manifest.package?.checksumSha256 ?? existing?.checksumSha256 ?? `source-backed:${manifest.pluginId}`,
      sourceKind: existing?.sourceKind ?? 'BUNDLED',
      sourceUri: existing?.sourceUri ?? source.packageDir,
      trustLevel: existing?.trustLevel ?? 'OFFICIAL'
    };
    await this.runDataMigration(prepared, async (fromDataVersion) => {
      await this.migrateDeclaredDatabases(source.plugin, prepared);
      const context = this.lifecycleContext(
        source.plugin,
        prepared,
        existing,
        fromDataVersion,
        source.lifecycleAuthority === 'platform'
      );
      try {
        await source.plugin.lifecycle?.migrateData?.(context);
      } finally {
        context.databases?.closeAll();
      }
    });
  }

  private async syncInstalledDefinitions(): Promise<void> {
    if (!this.hasInstallationModel()) {
      return;
    }
    const installed = await this.db.pluginInstallation.findMany({
      where: { status: PluginInstallationStatus.INSTALLED }
    });
    for (const installation of installed) {
      const packageManifest = pluginPackageManifestSchema.safeParse(installation.packageManifestJson);
      if (!packageManifest.success) {
        continue;
      }
      await this.db.pluginDefinition.upsert({
        where: {
          pluginId_version: {
            pluginId: packageManifest.data.pluginId,
            version: packageManifest.data.version
          }
        },
        create: {
          pluginId: packageManifest.data.pluginId,
          version: packageManifest.data.version,
          name: packageManifest.data.name,
          description: packageManifest.data.description,
          manifestJson: toJsonInput(packageManifestToStoredManifest(packageManifest.data)),
          compatibilityJson: toJsonInput({
            coreApiVersion: PLUGIN_CORE_API_VERSION,
            coreApiRange: packageManifest.data.coreApiRange
          }),
          dependencyJson: toJsonInput(packageManifest.data.dependencies),
          checksumSha256: installation.checksumSha256,
        },
        update: {
          name: packageManifest.data.name,
          description: packageManifest.data.description,
          manifestJson: toJsonInput(packageManifestToStoredManifest(packageManifest.data)),
          compatibilityJson: toJsonInput({
            coreApiVersion: PLUGIN_CORE_API_VERSION,
            coreApiRange: packageManifest.data.coreApiRange
          }),
          dependencyJson: toJsonInput(packageManifest.data.dependencies),
          checksumSha256: installation.checksumSha256,
        }
      });
      await this.syncPermissionActions(
        pluginPermissionActions(packageManifest.data),
        (action) => `Allows ${action} for ${packageManifest.data.pluginId}.`
      );
      await this.syncPluginRoles(packageManifest.data.pluginId, packageManifest.data.roles, {});
    }
  }

  private async scopeLineage(scopeId: string): Promise<string[]> {
    const physicalLineage = await this.physicalScopeLineage(scopeId);
    // Bot Profiles v2: a chat uses one profile (and its parents); Community Governor writes that profile per chat
    // instead of the host layering the community's profile under the group's.
    if ((await this.profilesMode()).v2) return physicalLineage;
    const inheritedScopeIds = await this.resolveCommunityInheritanceScopes(scopeId);
    const inheritedLineages: string[] = [];
    for (const inheritedScopeId of inheritedScopeIds) {
      if (!physicalLineage.includes(inheritedScopeId)) {
        inheritedLineages.push(...(await this.physicalScopeLineage(inheritedScopeId)));
      }
    }
    return unique([
      ...inheritedLineages,
      ...physicalLineage
    ]);
  }

  private async physicalScopeLineage(scopeId: string): Promise<string[]> {
    const lineage: string[] = [];
    const visited = new Set<string>();
    let currentScopeId: string | null = scopeId;

    while (currentScopeId) {
      if (visited.has(currentScopeId)) {
        throw new Error(`Bot Profile hierarchy contains a cycle at ${currentScopeId}`);
      }
      visited.add(currentScopeId);
      const scope = await this.findScopeById(currentScopeId);
      if (!scope) {
        throw unknownPluginScope(currentScopeId);
      }
      lineage.unshift(scope.id);
      currentScopeId = scope.parentScopeId;
    }

    return lineage;
  }

  private async resolveCommunityInheritanceScopes(scopeId: string): Promise<string[]> {
    const scopeGroups = this.db.chatProfile as PrismaClient['chatProfile'] | undefined;
    if (!scopeGroups) {
      return [];
    }

    const links = await scopeGroups.findMany({
      where: { botProfileId: scopeId, botProfile: { whatsAppAccountId: this.whatsAppAccountId }, group: { runtimeBindingId: this.runtimeBindingId } },
      take: 2,
      orderBy: { id: 'asc' },
      select: { groupId: true }
    });
    if (links.length !== 1) {
      return [];
    }
    const inheritedLinks = await scopeGroups.findMany({
      where: {
        groupId: links[0]!.groupId,
        inheritedFromCommunityGroupId: { not: null },
        botProfile: {
          whatsAppAccountId: this.whatsAppAccountId
        }
      },
      select: { botProfileId: true },
      orderBy: { id: 'asc' }
    });
    return unique(inheritedLinks.map((link) => link.botProfileId));
  }

  private async validateEffectiveConfig(
    manifest: PluginManifest,
    pluginId: string,
    scopeId: string,
    directConfig: Record<string, unknown>
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      const scopeIds = await this.scopeLineage(scopeId);
      const instances = await this.db.pluginInstance.findMany({
        where: {
          pluginId,
          botProfileId: { in: scopeIds }
        }
      });
      const byScope = new Map(instances.map((instance) => [instance.botProfileId, asConfigRecord(instance.configJson)]));
      byScope.set(scopeId, directConfig);
      const merged: Record<string, unknown> = {};
      for (const inheritedScopeId of scopeIds) {
        mergeConfigRecords(merged, byScope.get(inheritedScopeId) ?? {});
      }
      await this.resolvedConfig(manifest, scopeId, merged, undefined, true);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private async validateEffectiveIdentityConfig(
    manifest: PluginManifest,
    pluginId: string,
    scopeId: string,
    identityId: string,
    scopedIdentityConfig: Record<string, unknown>
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      const scopeIds = await this.scopeLineage(scopeId);
      const instances = await this.db.pluginInstance.findMany({
        where: {
          pluginId,
          botProfileId: { in: scopeIds }
        }
      });
      const byScope = new Map(instances.map((instance) => [instance.botProfileId, asConfigRecord(instance.configJson)]));
      const merged: Record<string, unknown> = {};
      for (const inheritedScopeId of scopeIds) {
        mergeConfigRecords(merged, byScope.get(inheritedScopeId) ?? {});
      }

      const identityConfigs = await this.db.pluginIdentityConfig.findMany({
        where: {
          whatsAppAccountId: this.whatsAppAccountId,
          pluginId,
          identityId,
          OR: [
            { botProfileId: null },
            { botProfileId: scopeId }
          ]
        }
      });
      const userWide = identityConfigs.find((config) => config.botProfileId === null);
      if (userWide) {
        mergeConfigRecords(merged, asConfigRecord(userWide.configJson));
      }
      mergeConfigRecords(merged, scopedIdentityConfig);
      await this.resolvedConfig(manifest, scopeId, merged, undefined, true);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private async auditPluginConfigMutation(input: {
    actorIdentityId: string;
    scopeId: string;
    action: string;
    pluginId: string;
    targetJson: Record<string, unknown>;
  }): Promise<void> {
    await this.audit.record({
      actorIdentityId: await this.requireActorIdentityId(input.actorIdentityId),
      scopeId: input.scopeId,
      action: input.action,
      targetJson: input.targetJson
    });
  }

  private async syncPermissionActions(
    actions: string[],
    descriptionFor: (action: string) => string
  ): Promise<void> {
    for (const action of actions) {
      await this.db.permission.upsert({
        where: { action },
        create: {
          action,
          description: descriptionFor(action)
        },
        update: {}
      });
    }
  }

  private async syncPluginRoles(
    pluginId: string,
    roles: NonNullable<PluginManifest['roles']>,
    messages: PluginManifest['defaultMessages']
  ): Promise<void> {
    const removed = await this.db.$transaction(async (tx) =>
      this.syncPluginRolesLocked(tx as PrismaClient, pluginId, roles, messages));
    for (const item of removed) await this.audit.record({
      action: 'plugin.role.removed',
      targetJson: { pluginId, roleName: item.name, assignmentsRemoved: item.assignmentsRemoved }
    });
  }

  private async syncPluginRolesLocked(
    db: PrismaClient,
    pluginId: string,
    roles: NonNullable<PluginManifest['roles']>,
    messages: PluginManifest['defaultMessages']
  ): Promise<Array<{ name: string; assignmentsRemoved: number }>> {
    await db.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`plugin-role:${pluginId}`}, 8357291::bigint))`);
    const installed = await db.pluginInstallation.findFirst({
      where: { pluginId, status: PluginInstallationStatus.INSTALLED },
      orderBy: [{ installedAt: 'desc' }]
    });
    if (!installed) roles = [];
    else {
      const stored = installed.manifestJson;
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        const manifest = stored as Record<string, unknown>;
        if (Array.isArray(manifest.roles)) roles = manifest.roles as NonNullable<PluginManifest['roles']>;
        if (manifest.defaultMessages && typeof manifest.defaultMessages === 'object' && !Array.isArray(manifest.defaultMessages)) {
          messages = manifest.defaultMessages as PluginManifest['defaultMessages'];
        }
      }
    }
    const prefix = `${pluginId}:`;
    const desired = new Set(roles.map((role) => `${prefix}${role.key}`));
    const existing = await db.role.findMany({
      where: { name: { startsWith: prefix }, builtIn: false },
      select: { id: true, name: true, description: true, builtIn: true, humanOnly: true,
        permissions: { select: { id: true, permissionId: true, effect: true } } }
    });
    const existingByName = new Map(existing.map((role) => [role.name, role]));
    for (const role of roles) {
      const name = `${prefix}${role.key}`;
      if (role.permissions.some((action) => !pluginOwnsRolePermission(pluginId, action))) {
        throw new Error(`Role ${name} grants a permission outside its owner namespace`);
      }
      const previous = existingByName.get(name);
      const description = messages[role.descriptionKey] ?? previous?.description ?? role.descriptionKey;
      const humanOnly = role.humanOnly === true;
      const record = previous && previous.description === description && previous.humanOnly === humanOnly ? previous : await db.role.upsert({
        where: { name }, create: { name, description, builtIn: false, humanOnly }, update: { description, humanOnly }
      });
      if (record.builtIn) throw new Error(`Role ${name} collides with a built-in role`);
      const grants = await db.permission.findMany({
        where: { action: { in: role.permissions } }, select: { id: true, action: true }
      });
      if (grants.length !== role.permissions.length) throw new Error(`Role ${name} has an unknown permission`);
      const grantIds = grants.map((grant) => grant.id);
      const oldGrants = new Map(previous?.permissions.map((permission) => [permission.permissionId, permission]) ?? []);
      const staleGrants = [...oldGrants.values()].filter((permission) => !grantIds.includes(permission.permissionId));
      if (staleGrants.length) await db.rolePermission.deleteMany({ where: { id: { in: staleGrants.map((permission) => permission.id) } } });
      for (const grant of grants) {
        const old = oldGrants.get(grant.id);
        if (old?.effect !== PermissionEffect.ALLOW) await db.rolePermission.upsert({
          where: { roleId_permissionId: { roleId: record.id, permissionId: grant.id } },
          create: { roleId: record.id, permissionId: grant.id, effect: PermissionEffect.ALLOW },
          update: { effect: PermissionEffect.ALLOW }
        });
      }
    }
    const removed: Array<{ name: string; assignmentsRemoved: number }> = [];
    for (const old of existing) {
      if (desired.has(old.name)) continue;
      const assignments = await db.roleAssignment.findMany({ where: { roleId: old.id, revokedAt: null }, select: { id: true } });
      const assignmentsRemoved = assignments.length;
      if (assignments.length) await db.identityAccessRecord.updateMany({
        where: { sourceKind: 'ROLE_ASSIGNMENT', sourceId: { in: assignments.map((assignment) => assignment.id) } },
        data: { active: false }
      });
      await db.role.delete({ where: { id: old.id } });
      removed.push({ name: old.name, assignmentsRemoved });
    }
    return removed;
  }

  private async auditPluginIdentityConfigMutation(input: {
    actorIdentityId: string;
    scopeId: string;
    action: string;
    pluginId: string;
    targetIdentityId: string;
    targetJson: Record<string, unknown>;
  }): Promise<void> {
    await this.audit.record({
      actorIdentityId: await this.requireActorIdentityId(input.actorIdentityId),
      scopeId: input.scopeId,
      action: input.action,
      targetJson: input.targetJson,
      metadataJson: {
        targetIdentityId: input.targetIdentityId
      }
    });
  }

  private async recordLifecycleAudit(input: {
    actorIdentityId?: string | undefined;
    action: string;
    targetJson: Record<string, unknown>;
  }): Promise<void> {
    if (!input.actorIdentityId) {
      return;
    }
    await this.audit.record({
      actorIdentityId: await this.requireActorIdentityId(input.actorIdentityId),
      action: input.action,
      targetJson: input.targetJson
    });
  }

  private async requireIdentity(identityId: string): Promise<{ id: string }> {
    const cleanIdentityId = identityId.trim();
    if (!cleanIdentityId) {
      throw new Error('Plugin identity config requires an authoritative identity id.');
    }
    try {
      const identity = await this.identityAddresses.resolveStableIdentityById(cleanIdentityId);
      return { id: identity.identityId };
    } catch {
      throw new Error(`Authoritative identity ${cleanIdentityId} is unavailable.`);
    }
  }

  private async requireActorIdentityId(identityId: string): Promise<string> {
    return (await this.requireIdentity(identityId)).id;
  }

  explain(pluginId: string): string {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return `Unknown plugin: ${pluginId}`;
    }
    return [
      `${manifest.pluginId}@${manifest.version}`,
      `kind: ${manifest.kind}`,
      this.defaultDescription(manifest),
      `commands: ${manifest.commands.join(', ')}`,
      `events: ${(manifest.eventSubscriptions ?? []).join(', ') || 'none'}`,
      `permissions: ${manifest.requiredPermissions.join(', ') || 'none'}`,
      `capabilities: ${manifest.requiredBotCapabilities.join(', ') || 'none'}`,
      `dangerous: ${manifest.dangerousActions.join(', ') || 'none'}`,
      `jobs: ${manifest.backgroundJobs.join(', ') || 'none'}`
    ].join('\n');
  }

  getManifest(pluginId: string): PluginManifest | undefined {
    return this.manifests.find((manifest) => manifest.pluginId === pluginId);
  }

  /**
   * Another account's plugin settings, read with this runtime's plugin manifests: a crew standby uses it to serve
   * its employer's communities for crew roles (crewRoles.ts). Only for reads such as listEnabledScopes and resolveConfig.
   */
  readViewForAccount(whatsAppAccountId: string, runtimeBindingId: string): Pick<PluginManager, 'listEnabledScopes' | 'resolveConfig' | 'isEnabled'> {
    return new PluginManager(this.db, this.manifests, this.audit, { ...this.options, whatsAppAccountId, runtimeBindingId });
  }

  private async withRuntimeActivation(
    result: PluginLifecycleSummary,
    reason: PluginRuntimeActivationReason,
    pluginIds: string[],
    requestedBy?: string | undefined
  ): Promise<PluginLifecycleSummary> {
    const runtimeActivation = await this.requestRuntimeActivation(reason, pluginIds, requestedBy);
    return runtimeActivation ? { ...result, runtimeActivation } : result;
  }

  private async requestPartialInstallActivation(
    reason: 'plugin.install' | 'plugin.update',
    changedPluginIds: Set<string>,
    requestedBy?: string | undefined
  ): Promise<void> {
    if (changedPluginIds.size === 0) {
      return;
    }
    await this.requestRuntimeActivation(reason, [...changedPluginIds], requestedBy);
  }

  private requestRuntimeActivation(
    reason: PluginRuntimeActivationReason,
    pluginIds: string[],
    requestedBy?: string | undefined,
    force?: boolean | undefined
  ): Promise<PluginRuntimeActivationRequestResult | undefined> {
    const requester = this.options.requestRuntimeActivation;
    if (!requester) {
      return Promise.resolve(undefined);
    }
    return requester({
      reason,
      pluginIds: unique(pluginIds),
      ...(requestedBy ? { requestedBy } : {}),
      ...(force === undefined ? {} : { force })
    });
  }

  private defaultDescription(manifest: PluginManifest): string {
    return manifest.defaultMessages[manifest.descriptionKey] ?? manifest.descriptionKey;
  }
}

function asConfigRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function mergeConfigRecords(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(source)) {
    if (isPlainRecord(value) && isPlainRecord(target[key])) {
      mergeConfigRecords(target[key], value);
    } else {
      target[key] = cloneConfigValue(value);
    }
  }
  return target;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function cloneConfigValue(value: unknown): unknown {
  return isPlainRecord(value) || Array.isArray(value) ? structuredClone(value) : value;
}

function configWithEnablement(defaultConfig: Record<string, unknown>, currentConfig: unknown, enabled: boolean): Record<string, unknown> {
  const next = mergeConfigRecords(structuredClone(defaultConfig), asConfigRecord(currentConfig));
  if (typeof defaultConfig.enabled === 'boolean') {
    next.enabled = enabled;
  }
  return next;
}

async function fileSummary(filePath: string): Promise<{ exists: boolean; sizeBytes: number }> {
  try {
    const details = await stat(filePath);
    return { exists: true, sizeBytes: details.size };
  } catch (error) {
    if (isMissingFileError(error)) {
      return { exists: false, sizeBytes: 0 };
    }
    throw error;
  }
}

function formatDatabaseSummaries(summaries: PluginDatabaseFileSummary[]): string {
  if (summaries.length === 0) {
    return 'none';
  }
  return summaries.map((summary) => [
    `${summary.name}:${summary.engine}`,
    `exists=${summary.exists}`,
    `bytes=${summary.totalBytes}`,
    `path=${summary.path}`
  ].join(':')).join(',');
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function parseInstallSource(sourceKind: string, sourceUri: string): PluginInstallSource {
  switch (sourceKind) {
    case 'directory':
      return { kind: 'directory', uri: sourceUri };
    case 'archive':
      return { kind: 'archive', uri: sourceUri };
    case 'npm':
      return { kind: 'npm', uri: sourceUri };
    case 'git':
      return { kind: 'git', uri: sourceUri };
    default:
      throw new Error(`Unknown plugin source kind: ${sourceKind}`);
  }
}

function registrySourceToInstallSource(version: RegistryPluginVersion): PluginInstallSource {
  const source = version.source;
  switch (source.kind) {
    case 'directory':
      return { kind: 'directory', uri: source.uri };
    case 'archive':
      return {
        kind: 'archive',
        uri: source.uri,
        ...(version.checksumSha256 ? { checksumSha256: version.checksumSha256 } : {})
      };
    case 'npm':
      return {
        kind: 'npm',
        uri: source.uri,
        ...(source.packageName ? { packageName: source.packageName } : {})
      };
    case 'git':
      return {
        kind: 'git',
        uri: source.uri,
        ...(source.ref ? { ref: source.ref } : {})
      };
  }
}

function registryTrustToInstallationTrust(trust: string): PluginTrustLevel | undefined {
  switch (trust) {
    case 'official':
      return 'VERIFIED';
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

export function dependenciesFromInstallation(installation: PluginInstallation): PluginDependency[] {
  const packageManifest = pluginPackageManifestSchema.safeParse(installation.packageManifestJson);
  if (packageManifest.success) {
    return packageManifest.data.dependencies;
  }
  if (Array.isArray(installation.dependencyJson)) {
    const dependencies: PluginDependency[] = [];
    for (const value of installation.dependencyJson as unknown[]) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        continue;
      }
      const dependency = value as Record<string, unknown>;
      if (
        typeof dependency.pluginId === 'string' &&
        typeof dependency.versionRange === 'string' &&
        (dependency.optional === undefined || typeof dependency.optional === 'boolean')
      ) {
        dependencies.push({
          pluginId: dependency.pluginId,
          versionRange: dependency.versionRange,
          ...(typeof dependency.optional === 'boolean' ? { optional: dependency.optional } : {})
        });
      }
    }
    return dependencies;
  }
  return [];
}

function packageManifestFromRuntime(manifest: PluginManifest): PluginPackageManifest {
  // Bundled plugins have no wa-plugin.json, so their own manifest must declare
  // the title and author that a package would.
  const identity = validatePluginIdentity(manifest.pluginId, manifest);
  // An empty declaration needs no new persisted fields. Older runtimes must
  // still be able to read bundled installations after an image rollback.
  const subscriptions = manifest.operationCatalogVersion === 1 ? manifest.memberSubscriptions ?? []
    : manifest.memberSubscriptions?.length ? manifest.memberSubscriptions : undefined;
  return pluginPackageManifestSchema.parse({
    schemaVersion: subscriptions ? PLUGIN_PACKAGE_SCHEMA_VERSION : 2,
    pluginId: manifest.pluginId,
    name: identity.name,
    author: identity.author,
    description: manifest.defaultMessages[manifest.descriptionKey] ?? manifest.descriptionKey,
    kind: manifest.kind,
    version: manifest.version,
    coreApiRange: manifest.coreApiRange,
    entrypoint: manifest.package?.entrypoint ?? 'bundled',
    messageNamespace: manifest.messageNamespace,
    descriptionKey: manifest.descriptionKey,
    defaultMessages: manifest.defaultMessages,
    commands: manifest.commands,
    eventSubscriptions: manifest.eventSubscriptions ?? [],
    requiredPermissions: manifest.requiredPermissions,
    ...(manifest.operationCatalogVersion ? { operationCatalogVersion: manifest.operationCatalogVersion } : {}),
    ...(manifest.operationPermissions ? { operationPermissions: manifest.operationPermissions } : {}),
    roles: manifest.roles ?? [],
    requiredBotCapabilities: manifest.requiredBotCapabilities,
    dangerousActions: manifest.dangerousActions,
    backgroundJobs: manifest.backgroundJobs,
    backgroundJobAvailability: manifest.backgroundJobAvailability ?? 'enabled',
    cancellation: manifest.cancellation,
    externalActions: manifest.externalActions ?? [],
    consoleOperations: manifest.consoleOperations ?? [],
    ...(manifest.aiTasks && { aiTasks: manifest.aiTasks }),
    ...(subscriptions && { memberSubscriptions: subscriptions }),
    services: manifest.services ?? [],
    workflowActions: manifest.workflowActions ?? [],
    dependencies: manifest.dependencies ?? [],
    integrations: manifest.integrations,
    databases: manifest.databases ?? [],
    ownedData: manifest.ownedData ?? [],
    ...(manifest.assistant ? { assistant: manifest.assistant } : {}),
    ...(manifest.help ? { help: manifest.help } : {}),
    ...(manifest.dataVersion ? { dataVersion: manifest.dataVersion } : {}),
    ...(manifest.scopeClock ? { scopeClock: manifest.scopeClock } : {}),
    ...(manifest.queuePriority ? { queuePriority: manifest.queuePriority } : {}),
    ...(manifest.configuration ? { configuration: manifest.configuration } : {})
  });
}

async function packageManifestForBundledSync(
  manifest: PluginManifest,
  existing?: PluginInstallation | null | undefined
): Promise<PluginPackageManifest> {
  if (existing?.installedPath) {
    try {
      const packageManifest = await readPluginPackageManifest(existing.installedPath);
      if (packageManifest.pluginId === manifest.pluginId) {
        return packageManifest;
      }
    } catch {
      // Fall back to the runtime manifest for legacy bundled installs without a readable package manifest.
    }
  }
  return packageManifestFromRuntime(manifest);
}

function isOfficialCatalogDirectoryInstallation(installation: PluginInstallation): boolean {
  if (installation.sourceKind !== 'DIRECTORY') {
    return false;
  }
  return [installation.sourceUri, installation.installedPath]
    .filter((value): value is string => Boolean(value))
    .some((value) => value.includes('/src/plugins/official-catalog/'));
}

function storedManifestFromRuntime(manifest: PluginManifest): Record<string, unknown> {
  return {
    pluginId: manifest.pluginId,
    kind: manifest.kind,
    version: manifest.version,
    coreApiRange: manifest.coreApiRange,
    messageNamespace: manifest.messageNamespace,
    descriptionKey: manifest.descriptionKey,
    defaultMessages: manifest.defaultMessages,
    commands: manifest.commands,
    eventSubscriptions: manifest.eventSubscriptions ?? [],
    requiredPermissions: manifest.requiredPermissions,
    ...(manifest.operationCatalogVersion ? { operationCatalogVersion: manifest.operationCatalogVersion } : {}),
    ...(manifest.operationPermissions ? { operationPermissions: manifest.operationPermissions } : {}),
    roles: manifest.roles ?? [],
    requiredBotCapabilities: manifest.requiredBotCapabilities,
    dangerousActions: manifest.dangerousActions,
    backgroundJobs: manifest.backgroundJobs,
    backgroundJobAvailability: manifest.backgroundJobAvailability ?? 'enabled',
    cancellation: manifest.cancellation,
    externalActions: manifest.externalActions ?? [],
    consoleOperations: manifest.consoleOperations ?? [],
    dependencies: manifest.dependencies ?? [],
    integrations: manifest.integrations,
    ...(manifest.aiTasks && { aiTasks: manifest.aiTasks }),
    ...(manifest.memberSubscriptions && { memberSubscriptions: manifest.memberSubscriptions }),
    services: manifest.services ?? [],
    workflowActions: manifest.workflowActions ?? [],
    databases: manifest.databases ?? [],
    ownedData: manifest.ownedData ?? [],
    dataVersion: manifest.dataVersion,
    scopeClock: manifest.scopeClock,
    ...(manifest.queuePriority ? { queuePriority: manifest.queuePriority } : {}),
    configuration: manifest.configuration,
    assistant: manifest.assistant,
    help: manifest.help
  };
}

function toJsonInput(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

export function assertRemovalConsumersCanBeSnapshotted(
  activations: readonly PluginRuntimeActivation[],
  accountIds: readonly string[],
  now: Date = new Date()
): void {
  const freshnessCutoff = now.getTime() - PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS;
  for (const activation of activations) {
    if (activation.state === PluginRuntimeActivationState.STOPPED) {
      continue;
    }
    if (activation.state === PluginRuntimeActivationState.FAILED) {
      // A consumer that failed and stopped heartbeating is gone (e.g. it exited on the very revision being
      // removed): snapshot it like any other process, then abandon it explicitly once removal has begun.
      if (activation.heartbeatAt.getTime() < freshnessCutoff) continue;
      throw new Error(
        `Cannot begin plugin removal while runtime consumer ${activation.consumerKey} is FAILED: ${activation.lastError ?? 'no failure detail'}.`
      );
    }
    if (activation.heartbeatAt.getTime() < freshnessCutoff) {
      throw new Error(
        `Cannot begin plugin removal because runtime consumer ${activation.consumerKey} has a stale ${activation.state} heartbeat.`
      );
    }
  }
  for (const whatsAppAccountId of accountIds) {
    const accountConsumer = activations.find((activation) =>
      activation.whatsAppAccountId === whatsAppAccountId
    );
    if (!accountConsumer) {
      throw new Error(
        `Cannot begin plugin removal because WhatsApp account ${whatsAppAccountId} has no durable runtime activation record. Start its account runtime or standalone worker once and retry.`
      );
    }
  }
}

function safeParseConfig(manifest: PluginManifest, config: unknown): { ok: true } | { ok: false; reason: string } {
  try {
    manifest.configSchema.parse(config);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function manifestConfigKeys(manifest: PluginManifest): string[] {
  if ('keyof' in manifest.configSchema && typeof manifest.configSchema.keyof === 'function') {
    const keyEnum = manifest.configSchema.keyof();
    if (Array.isArray(keyEnum.options)) {
      return keyEnum.options.filter((key: unknown): key is string => typeof key === 'string').sort();
    }
  }
  return [];
}

export function isSensitiveConfigKey(key: string): boolean {
  return /(token|secret|password|api[-_]?key|auth|credential|private[-_]?key|access[-_]?key)/i.test(key);
}

function redactSensitiveConfig(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      isSensitiveConfigKey(key) ? '[redacted]' : value
    ])
  );
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function pluginScopeConfigKey(pluginId: string, scopeId: string): string {
  return `${pluginId}\u0000${scopeId}`;
}
