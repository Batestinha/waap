import type { PluginConsoleContext, PluginConsoleOperationRegistration } from '../packages/plugin-sdk/src/console-operations';
import { UnitResolver } from '../src/platform/governance/units/unitResolver';
import { historicalManifest } from './fixtures/historicalHost';
import path from 'node:path';
import { vi } from 'vitest';
import { PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import type { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { eventsPlugin } from '../.cache/official-plugin-tests/community-events/src';
import { parseEventsConfig } from '../.cache/official-plugin-tests/community-events/src/config';

export function consoleUnitFixture() {
  return {
    findFirst: vi.fn(async ({ where }) => ['scope-1', 'scope-empty'].includes(where.id) ? { id: where.id } : null),
    findUnique: vi.fn(async () => ({ kind: 'COMMUNITY', rootChatId: 'community@g.us', name: 'Community' }))
  };
}

// These locked 0.3 providers use a single id for both the unit and its settings.
export function historicalConsolePlugin<T extends { manifest: Parameters<typeof historicalManifest>[0]; registerConsoleOperations?: ((ctx: never) => PluginConsoleOperationRegistration[]) | undefined }>(plugin: T) {
  vi.spyOn(UnitResolver.prototype, 'profileForUnit').mockImplementation(async id => id);
  function rename(input: unknown, from: string, to: string): unknown {
    if (!input || typeof input !== 'object' || !(from in input)) return input;
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [k === from ? to : k, v]));
  }
  const toHost = (value: unknown) => rename(value, 'scopeId', 'unitId');
  const toPlugin = (value: unknown) => rename(value, 'unitId', 'scopeId');
  return {
    ...plugin,
    manifest: historicalManifest(plugin.manifest),
    registerConsoleOperations(context: PluginConsoleContext) {
      const groups = Object.create(context.groups);
      groups.communityForScope = context.groups.communityForUnit.bind(context.groups);
      const archive = context.archive;
      const legacy = { ...context, groups,
        archive: archive && { ...archive, exportChatSet: (input: unknown) =>
          archive.exportChatSet(toHost(input) as Parameters<typeof archive.exportChatSet>[0]) }, scopes: context.profiles, assertScope: context.assertUnit,
        executeRuntimeAction: (id: string, data: unknown, options: Parameters<PluginConsoleContext['executeRuntimeAction']>[2]) =>
          context.executeRuntimeAction(id, toHost(data), options).then(toPlugin) };
      return plugin.registerConsoleOperations!(legacy as never).map(({ operationId, handler }) => ({
        operationId,
        async handler(input: unknown) {
          const body = input && typeof input === 'object' && 'params' in input
            ? { ...input, params: toPlugin(input.params) } : toPlugin(input);
          return toHost(await handler(body));
        }
      }));
    }
  };
}

export function installEventsConsoleFixture(manager: unknown = {
  resolveConfig: vi.fn(async () => ({ config: parseEventsConfig({}) })),
  configure: vi.fn(async () => undefined)
}) {
  const plugin = historicalConsolePlugin(eventsPlugin);
  return vi.spyOn(PluginStoreService.prototype, 'consolePlugin').mockImplementation(async pluginId => {
    if (pluginId !== eventsPlugin.manifest.pluginId) return undefined;
    return {
      source: { plugin, packageDir: path.resolve('.cache/official-plugin-tests/community-events/src') },
      manager: { dataHomeFor: () => undefined, ...(manager as Partial<PluginManager>) }
      // A loaded plugin record carries more than this fixture needs.
    } as never;
  });
}
