import type { Logger } from 'pino';
import type { LoadedPluginRecord } from '../manager/pluginRuntimeLoader';
import { migratePluginDatabases } from './pluginDatabase';

export async function migrateRuntimePluginDatabases(input: {
  rootDir: string;
  whatsAppAccountId: string;
  plugins: readonly LoadedPluginRecord[];
  logger?: Logger | undefined;
}): Promise<void> {
  for (const record of input.plugins) {
    const declarations = record.plugin.manifest.databases ?? [];
    if (declarations.length === 0) {
      continue;
    }
    await migratePluginDatabases({
      rootDir: input.rootDir,
      whatsAppAccountId: input.whatsAppAccountId,
      pluginId: record.plugin.manifest.pluginId,
      declarations,
      packageDir: record.packageDir,
      logger: input.logger?.child({ pluginId: record.plugin.manifest.pluginId })
    });
  }
}
