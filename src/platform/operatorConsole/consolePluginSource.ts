import { PluginInstallationStatus, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { BUNDLED_PLUGIN_SOURCES } from '../pluginRuntime/registry';
import { pluginLoadPolicyFromConfig } from '../pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader, type LoadedPluginRecord } from '../pluginRuntime/manager/pluginRuntimeLoader';

/** Load an owner-scoped console provider without importing every installed plugin. */
export async function loadConsolePluginSource(
  db: PrismaClient, config: AppConfig, pluginId: string
): Promise<LoadedPluginRecord | undefined> {
  const installations = await db.pluginInstallation.findMany({
    where: { pluginId, status: { in: [PluginInstallationStatus.INSTALLED, PluginInstallationStatus.REMOVING] } },
    orderBy: [{ installedAt: 'desc' }]
  });
  if (installations.some((installation) => installation.status === PluginInstallationStatus.REMOVING)) {
    return undefined;
  }
  const bundled = BUNDLED_PLUGIN_SOURCES.find((source) => source.plugin.manifest.pluginId === pluginId);
  if (bundled) return bundled;
  const loader = new PluginRuntimeLoader({ db, policy: pluginLoadPolicyFromConfig(config) });
  for (const installation of installations) {
    try {
      // Keep the runtime's signature, content, identity and trust checks for every new read or mutation.
      const record = await loader.loadInstallation(installation);
      if (record) return record;
    } catch {
      // Match runtime selection: rejected installations cannot supply console code or config schemas.
    }
  }
  return undefined;
}
