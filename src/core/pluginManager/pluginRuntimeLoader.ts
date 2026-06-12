import { pathToFileURL } from 'node:url';
import { PluginInstallationStatus, type PluginInstallation, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { logger } from '../../logger';
import type { BotPlugin } from '../../plugins/pluginTypes';
import { validatePluginManifest } from '../../plugins/pluginManifest';
import { satisfiesSemverRange } from '../../plugins/semver';
import { PLUGIN_CORE_API_VERSION } from '../../plugins/pluginCoreApi';
import {
  assertRuntimeManifestMatchesPackage,
  extractBotPlugin,
  isPackageCompatibleWithCore,
  pluginPackageManifestSchema,
  resolvePluginEntrypoint
} from './pluginPackageManifest';
import { isTrustLevelLoadable, type PluginLoadPolicy } from './pluginTrust';

export interface PluginRuntimeLoaderOptions {
  db?: PrismaClient | undefined;
  bundledPlugins?: BotPlugin[] | undefined;
  policy: PluginLoadPolicy;
}

export interface LoadedPluginRuntime {
  plugins: BotPlugin[];
  skipped: Array<{ pluginId: string; reason: string }>;
}

type InstallationRecord = Pick<
  PluginInstallation,
  'pluginId' | 'version' | 'status' | 'installedPath' | 'trustLevel' | 'packageManifestJson'
>;

export class PluginRuntimeLoader {
  private readonly db: PrismaClient;
  private readonly bundledPlugins: BotPlugin[];

  constructor(private readonly options: PluginRuntimeLoaderOptions) {
    this.db = options.db ?? prisma;
    this.bundledPlugins = options.bundledPlugins ?? [];
  }

  async loadPlugins(): Promise<LoadedPluginRuntime> {
    const skipped: LoadedPluginRuntime['skipped'] = [];
    const loaded: BotPlugin[] = [...this.bundledPlugins];
    const installations = await this.db.pluginInstallation.findMany({
      where: { status: PluginInstallationStatus.INSTALLED },
      orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }]
    });
    const seen = new Set(this.bundledPlugins.map((plugin) => plugin.manifest.pluginId));
    for (const installation of installations) {
      if (seen.has(installation.pluginId)) {
        continue;
      }
      try {
        const plugin = await this.loadInstallation(installation);
        if (!plugin) {
          skipped.push({ pluginId: installation.pluginId, reason: 'not loadable by trust or compatibility policy' });
          continue;
        }
        loaded.push(plugin);
        seen.add(plugin.manifest.pluginId);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn({ error, pluginId: installation.pluginId }, 'Plugin runtime load failed');
        skipped.push({ pluginId: installation.pluginId, reason });
      }
    }

    return {
      plugins: orderPluginsByDependencies(loaded),
      skipped
    };
  }

  async loadInstallation(installation: InstallationRecord): Promise<BotPlugin | undefined> {
    if (!isTrustLevelLoadable(installation.trustLevel, this.options.policy)) {
      return undefined;
    }
    if (!installation.installedPath) {
      return undefined;
    }
    const packageManifest = pluginPackageManifestSchema.parse(installation.packageManifestJson);
    if (!isPackageCompatibleWithCore(packageManifest)) {
      return undefined;
    }
    const entrypoint = await resolvePluginEntrypoint(installation.installedPath, packageManifest.entrypoint);
    const moduleValue = await import(pathToFileURL(entrypoint).href);
    const plugin = extractBotPlugin(moduleValue);
    validatePluginManifest(plugin.manifest);
    assertRuntimeManifestMatchesPackage(plugin.manifest, packageManifest);
    return plugin;
  }
}

export function orderPluginsByDependencies(plugins: BotPlugin[]): BotPlugin[] {
  const byId = new Map(plugins.map((plugin) => [plugin.manifest.pluginId, plugin]));
  const ordered: BotPlugin[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (plugin: BotPlugin) => {
    const pluginId = plugin.manifest.pluginId;
    if (visited.has(pluginId)) {
      return;
    }
    if (visiting.has(pluginId)) {
      throw new Error(`Plugin dependency cycle detected at ${pluginId}.`);
    }
    visiting.add(pluginId);
    for (const dependency of plugin.manifest.dependencies ?? []) {
      const dependencyPlugin = byId.get(dependency.pluginId);
      if (dependencyPlugin && satisfiesSemverRange(dependencyPlugin.manifest.version, dependency.versionRange)) {
        visit(dependencyPlugin);
      }
    }
    visiting.delete(pluginId);
    visited.add(pluginId);
    ordered.push(plugin);
  };

  for (const plugin of plugins) {
    visit(plugin);
  }
  return ordered;
}

export function compatibleWithCurrentCore(coreApiRange: string): boolean {
  return satisfiesSemverRange(PLUGIN_CORE_API_VERSION, coreApiRange);
}
