import type { PluginPackageManifest } from "./pluginPackageManifest";
import { assertPackageBuild } from './pluginSdkFloor';
import { workspaceDependency, managerId } from './workspacePluginCutover';
import { validateWorkspaceOwners } from '../../../../packages/plugin-sdk/src/workspace-capabilities';
import { importPluginModule } from './pluginModule';
import { compareInstalledPackage } from './installedPackageRecord';
import { verifyImmutablePluginDirectory } from './pluginPackageSource';
import { registerPluginConfigControls } from '../runtime/pluginConfigControls';
import { pluginPackageControlDescriptors } from '../../operatorConsole/controlCatalog/pluginPackageControls';
import { PluginInstallationStatus, type PluginInstallation, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { logger } from '../../logging/logger';
import type { BotPlugin } from '../types';
import { validatePluginManifest } from '../manifest';
import { satisfiesSemverRange } from '../semver';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import {
  assertRuntimeManifestMatchesPackage,
  extractBotPlugin,
  isPackageCompatibleWithCore,
  pluginPackageManifestSchema,
  readPluginPackageManifest,
  resolvePluginEntrypoint
} from './pluginPackageManifest';
import { isTrustLevelLoadable, type PluginLoadPolicy } from './pluginTrust';
import { retiredCommunityAdminPluginMessage, isRetiredCommunityAdminPlugin } from './retiredCommunityAdminPlugins';

export interface PluginRuntimeLoaderOptions {
  /** A corrupt package must not replace a known working set with a partial one. */
  failOnLoadError?: boolean;
  db?: PrismaClient | undefined;
  bundledPlugins?: PluginRuntimeSource[] | undefined;
  policy: PluginLoadPolicy;
  /**
   * Console readers only: how one installation is loaded inside loadPlugins (for example reusing a verified load
   * of an immutable artifact). Account runtimes leave it unset and verify every installation as they load it.
   */
  loadInstallationWith?: ((installation: PluginInstallation, loader: PluginRuntimeLoader) => Promise<LoadedPluginRecord | undefined>) | undefined;
}

export interface PluginRuntimeSource {
  plugin: BotPlugin;
  packageDir: string;
  /**
   * Grants access to platform-only lifecycle services for code compiled into
   * this repository. Installed packages never receive this marker from their
   * manifest, trust label, install path, or a previous installation.
   */
  lifecycleAuthority?: 'platform' | undefined;
}

export interface LoadedPluginRecord extends PluginRuntimeSource {
  verifiedDigest?: string | undefined;
  verifiedConversation?: boolean | undefined;
  /** The package's name (wa-plugin.json): packaged plugins may leave it out of their code manifest. */
  packageName?: string | undefined;
}

export interface LoadedPluginRuntime {
  plugins: BotPlugin[];
  pluginRecords: LoadedPluginRecord[];
  skipped: Array<{ pluginId: string; reason: string }>;
}

type InstallationRecord = Pick<
  PluginInstallation,
  'pluginId' | 'version' | 'status' | 'installedPath' | 'trustLevel' | 'packageManifestJson' |
  'sourceKind' | 'checksumSha256'
>;

export class PluginRuntimeLoader {
  private readonly db: PrismaClient;
  private readonly bundledPlugins: PluginRuntimeSource[];

  constructor(private readonly options: PluginRuntimeLoaderOptions) {
    this.db = options.db ?? prisma;
    this.bundledPlugins = options.bundledPlugins ?? [];
  }

  async loadPlugins(): Promise<LoadedPluginRuntime> {
    const skipped: LoadedPluginRuntime['skipped'] = [];
    const lifecycleInstallations = await this.db.pluginInstallation.findMany({
      where: {
        status: {
          in: [PluginInstallationStatus.INSTALLED, PluginInstallationStatus.REMOVING]
        }
      },
      orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
    });
    const removingPluginIds = new Set(
      lifecycleInstallations
        .filter((installation) => installation.status === PluginInstallationStatus.REMOVING)
        .map((installation) => installation.pluginId)
    );
    const loaded: LoadedPluginRecord[] = this.bundledPlugins.filter(
      (record) => !removingPluginIds.has(record.plugin.manifest.pluginId)
    );
    const installations = lifecycleInstallations.filter(
      (installation) => installation.status === PluginInstallationStatus.INSTALLED
    );
    const seen = new Set(loaded.map((record) => record.plugin.manifest.pluginId));
    for (const installation of installations) {
      if (seen.has(installation.pluginId)) {
        continue;
      }
      try {
        const record = this.options.loadInstallationWith
          ? await this.options.loadInstallationWith(installation, this)
          : await this.loadInstallation(installation);
        if (!record) {
          skipped.push({ pluginId: installation.pluginId, reason: 'not loadable by trust or compatibility policy' });
          continue;
        }
        loaded.push(record);
        seen.add(record.plugin.manifest.pluginId);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn({ error, reason, pluginId: installation.pluginId }, 'Plugin runtime load failed');
        if (this.options.failOnLoadError) throw new Error('Failed to validate plugin ' + installation.pluginId, { cause: error });
        skipped.push({ pluginId: installation.pluginId, reason });
      }
    }

    if (seen.has('official.workspace-connector') && seen.has(managerId)) {
      throw new Error('Integration Manager and Workspace Connector require one coordinated activation.');
    }
    validateWorkspaceOwners(loaded.map(record => record.plugin.manifest));
    const pluginRecords = orderPluginRecordsByDependencies(loaded);
    return {
      plugins: pluginRecords.map((record) => record.plugin),
      pluginRecords,
      skipped
    };
  }

  async loadInstallation(installation: InstallationRecord): Promise<LoadedPluginRecord | undefined> {
    await assertPackageBuild({ ...(installation.packageManifestJson as object), pluginId: installation.pluginId, version: installation.version } as PluginPackageManifest, installation.installedPath);
    // Refuse before the package is imported. Its module registers services at load, and a duplicate registration exits the account runtime.
    if (isRetiredCommunityAdminPlugin(installation.pluginId)) {
      throw new Error(retiredCommunityAdminPluginMessage(installation.pluginId));
    }
    if (!isTrustLevelLoadable(installation.trustLevel, this.options.policy)) {
      return undefined;
    }
    if (!installation.installedPath) {
      return undefined;
    }
    let packageManifest = pluginPackageManifestSchema.parse(installation.packageManifestJson);
    if (!isPackageCompatibleWithCore(packageManifest)) {
      return undefined;
    }
    if (packageManifest.pluginId !== installation.pluginId || packageManifest.version !== installation.version) {
      throw new Error('Installed plugin identity differs from its package metadata');
    }
    if (installation.installedPath.split(/[\\/]/).includes('.artifacts')) {
      if (!installation.checksumSha256) throw new Error('Installed plugin artifact has no recorded checksum');
      await verifyImmutablePluginDirectory({ packageDir: installation.installedPath, pluginId: installation.pluginId,
        version: installation.version, checksumSha256: installation.checksumSha256 });
      const storedPackage = await readPluginPackageManifest(installation.installedPath);
      // Fields an older installing host could not record (a newer manifest field) may differ; nothing else may.
      const comparison = compareInstalledPackage(storedPackage, packageManifest, installation.packageManifestJson);
      if (!comparison.matches) {
        throw new Error(`Installed plugin package metadata changed${comparison.refused.length ? ` (unrecorded: ${comparison.refused.join(', ')})` : ''}`);
      }
      if (comparison.tolerated.length) {
        logger.info({ pluginId: installation.pluginId, version: installation.version, fields: comparison.tolerated },
          'Plugin manifest fields the installing host did not record were taken from the verified artifact');
      }
      packageManifest = storedPackage;
    }
    const entrypoint = await resolvePluginEntrypoint(installation.installedPath, packageManifest.entrypoint);
    const moduleValue = await importPluginModule(entrypoint);
    const plugin = extractBotPlugin(moduleValue);
    validatePluginManifest(plugin.manifest);
    assertRuntimeManifestMatchesPackage(plugin.manifest, packageManifest);
    if (plugin.manifest.execution) {
      if (typeof plugin.onExecution !== 'function') throw new Error('Bot plugins must export onExecution.');
      if (plugin.registerCommands || plugin.registerHooks || plugin.registerAssistantTools || plugin.registerServices ||
        plugin.registerDurable || plugin.registerExternalActions || plugin.resolveGroupTimezone || plugin.registerCancellations) {
        throw new Error('Execution v1 cannot be combined with legacy runtime hooks.');
      }
      if (plugin.manifest.requiredPermissions.length || plugin.manifest.requiredBotCapabilities.length) {
        throw new Error('Execution v1 only provides scoped storage and plain replies.');
      }
    }
    registerPluginConfigControls(plugin.manifest, pluginPackageControlDescriptors({
      pluginId: packageManifest.pluginId,
      pluginName: packageManifest.name,
      operatorConsole: packageManifest.operatorConsole,
      unitClock: packageManifest.unitClock
    }));
    return {
      plugin,
      packageDir: installation.installedPath,
      verifiedConversation: installation.sourceKind === 'ARCHIVE' &&
        (installation.trustLevel === 'OFFICIAL' || installation.trustLevel === 'VERIFIED') &&
        installation.installedPath.split('/').includes('.artifacts') &&
        !!packageManifest.hostContracts?.some(item => item.contract === 'host.conversation.v1'),
      verifiedDigest: installation.installedPath.split('/').includes('.artifacts') ? installation.checksumSha256 ?? undefined : undefined,
      packageName: packageManifest.name
    };
  }
}

export function orderPluginsByDependencies(plugins: BotPlugin[]): BotPlugin[] {
  return orderPluginRecordsByDependencies(plugins.map((plugin) => ({ plugin, packageDir: '' }))).map((record) => record.plugin);
}

export function orderPluginRecordsByDependencies<T extends { plugin: BotPlugin }>(records: T[]): T[] {
  const byId = new Map(records.map((record) => [record.plugin.manifest.pluginId, record]));
  const ordered: T[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (record: T) => {
    const pluginId = record.plugin.manifest.pluginId;
    if (visited.has(pluginId)) {
      return;
    }
    if (visiting.has(pluginId)) {
      throw new Error(`Plugin dependency cycle detected at ${pluginId}.`);
    }
    visiting.add(pluginId);
    for (const declared of record.plugin.manifest.dependencies ?? []) {
      const dependency = workspaceDependency(declared, byId.has(managerId));
      const dependencyRecord = byId.get(dependency.pluginId);
      if (dependencyRecord && satisfiesSemverRange(dependencyRecord.plugin.manifest.version, dependency.versionRange)) {
        visit(dependencyRecord);
      }
    }
    visiting.delete(pluginId);
    visited.add(pluginId);
    ordered.push(record);
  };

  for (const record of records) {
    visit(record);
  }
  return ordered;
}

export function compatibleWithCurrentCore(coreApiRange: string): boolean {
  return satisfiesSemverRange(PLUGIN_CORE_API_VERSION, coreApiRange);
}
