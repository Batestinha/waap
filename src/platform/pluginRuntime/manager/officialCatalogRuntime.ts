import { PluginInstallationStatus, type PrismaClient } from '@prisma/client';
import { OFFICIAL_CATALOG_PLUGIN_SOURCES } from '../../../plugins/official';
import type { BotPlugin } from '../types';
import type { PluginRuntimeSource } from './pluginRuntimeLoader';
import { migrateOfficialPluginIds } from './officialPluginIdMigration';

export async function installedOfficialCatalogPluginSources(db: PrismaClient): Promise<PluginRuntimeSource[]> {
  await migrateOfficialPluginIds(db);
  const officialCatalogById = new Map(OFFICIAL_CATALOG_PLUGIN_SOURCES.map((source) => [source.plugin.manifest.pluginId, source]));
  const installations = await db.pluginInstallation.findMany({
    where: {
      status: PluginInstallationStatus.INSTALLED,
      pluginId: { in: [...officialCatalogById.keys()] }
    },
    select: { pluginId: true }
  });
  const installedPluginIds = new Set(installations.map((installation) => installation.pluginId));
  return OFFICIAL_CATALOG_PLUGIN_SOURCES.filter((source) => installedPluginIds.has(source.plugin.manifest.pluginId));
}

export async function installedOfficialCatalogPlugins(db: PrismaClient): Promise<BotPlugin[]> {
  return (await installedOfficialCatalogPluginSources(db)).map((source) => source.plugin);
}
