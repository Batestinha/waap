import {
  createPluginDatabaseRegistry as createRegistry, migratePluginDatabases as migrate,
  type PluginDatabaseRegistryOptions, type PluginDatabaseMigrationOptions
} from '../../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginDatabaseManifest } from '../../packages/plugin-sdk/src/manifest';
export * from '../../src/platform/pluginRuntime/runtime/pluginDatabase';

type HistoricalDatabase = Omit<PluginDatabaseManifest, 'binding'> & { scope: 'account' };
type Options<T> = Omit<T, 'declarations'> & { declarations: readonly (HistoricalDatabase | PluginDatabaseManifest)[] };

// Only the test host accepts account-scoped 0.3 database declarations.
function declarations(options: Options<PluginDatabaseRegistryOptions>): PluginDatabaseManifest[] {
  return options.declarations.map(entry => {
    if ('binding' in entry) return entry;
    const { scope, ...rest } = entry;
    return { ...rest, binding: scope };
  });
}

export function createPluginDatabaseRegistry(options: Options<PluginDatabaseRegistryOptions>) {
  return createRegistry({ ...options, declarations: declarations(options) });
}

export function migratePluginDatabases(options: Options<PluginDatabaseMigrationOptions>) {
  return migrate({ ...options, declarations: declarations(options) });
}
