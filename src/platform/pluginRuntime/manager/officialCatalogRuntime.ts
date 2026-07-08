import { PluginInstallationStatus, type PrismaClient } from '@prisma/client';
import { OFFICIAL_CATALOG_PLUGINS } from '../../../plugins/official';
import type { BotPlugin } from '../types';

export async function installedOfficialCatalogPlugins(db: PrismaClient): Promise<BotPlugin[]> {
  const officialCatalogById = new Map(OFFICIAL_CATALOG_PLUGINS.map((plugin) => [plugin.manifest.pluginId, plugin]));
  const installations = await db.pluginInstallation.findMany({
    where: {
      status: PluginInstallationStatus.INSTALLED,
      pluginId: { in: [...officialCatalogById.keys()] }
    },
    select: { pluginId: true }
  });
  const installedPluginIds = new Set(installations.map((installation) => installation.pluginId));
  return OFFICIAL_CATALOG_PLUGINS.filter((plugin) => installedPluginIds.has(plugin.manifest.pluginId));
}
