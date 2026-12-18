import { canonicalTimezone, ScopeClockResolutionError, type GroupTimezoneResolver } from '../../governance/scopes/scopeClock';
import type { BotPlugin } from '../types';
import type { PluginDatabaseRegistry } from './pluginDatabase';

/** Providers own their lookup; the host supplies account-isolated storage and validates the result. */
export function createPluginGroupTimezoneResolver(input: {
  plugins: readonly BotPlugin[];
  isEnabled(pluginId: string, unitId: string): Promise<boolean>;
  databasesFor(plugin: BotPlugin): PluginDatabaseRegistry | undefined;
}): GroupTimezoneResolver {
  const providers = input.plugins.filter((plugin) => {
    const declared = plugin.manifest.scopeClock?.providesGroupTimezones === true;
    if (declared !== (typeof plugin.resolveGroupTimezone === 'function')) {
      throw new Error(`Plugin group timezone declaration mismatch: ${plugin.manifest.pluginId}`);
    }
    return declared;
  });
  return async (unitId, groupWid) => {
    let result: Awaited<ReturnType<GroupTimezoneResolver>>;
    for (const plugin of providers) {
      if (!await input.isEnabled(plugin.manifest.pluginId, unitId)) continue;
      const resource = await plugin.resolveGroupTimezone!({ unitId, groupWid, databases: input.databasesFor(plugin) });
      if (!resource) continue;
      if (result) throw new ScopeClockResolutionError(`Multiple resources provide the clock for this group: ${unitId}`);
      if (!resource.resourceId.trim()) throw new ScopeClockResolutionError('Group timezone requires a resource identity');
      result = { timezone: canonicalTimezone(resource.timezone), resourceId: resource.resourceId, pluginId: plugin.manifest.pluginId };
    }
    return result;
  };
}
