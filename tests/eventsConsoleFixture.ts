import path from 'node:path';
import { vi } from 'vitest';
import { PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import type { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { eventsPlugin } from '../.cache/official-plugin-tests/community-events/src';
import { parseEventsConfig } from '../.cache/official-plugin-tests/community-events/src/config';

/** Replace package discovery only; operations still use the real provider and host capabilities. */
export function installEventsConsoleFixture(manager: unknown = {
  resolveConfig: vi.fn(async () => ({ config: parseEventsConfig({}) })),
  configure: vi.fn(async () => undefined)
}) {
  return vi.spyOn(PluginStoreService.prototype, 'consolePlugin').mockImplementation(async pluginId => {
    if (pluginId !== eventsPlugin.manifest.pluginId) return undefined;
    return {
      source: { plugin: eventsPlugin, packageDir: path.resolve('.cache/official-plugin-tests/community-events/src') },
      manager: manager as PluginManager
      // A loaded plugin record carries more than this fixture needs.
    } as never;
  });
}
