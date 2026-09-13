import path from 'node:path';
import { vi } from 'vitest';
import { PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import type { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { eventsPlugin } from '../src/plugins/official/community-events';
import { parseEventsConfig } from '../src/plugins/official/community-events/config';

/** Replace package discovery only; operations still use the real provider and host capabilities. */
export function installEventsConsoleFixture(manager: unknown = {
  resolveConfig: vi.fn(async () => ({ config: parseEventsConfig({}) })),
  configure: vi.fn(async () => undefined)
}) {
  return vi.spyOn(PluginStoreService.prototype, 'consolePlugin').mockImplementation(async pluginId => {
    if (pluginId !== eventsPlugin.manifest.pluginId) return undefined;
    return {
      source: { plugin: eventsPlugin, packageDir: path.resolve('src/plugins/official/community-events') },
      manager: manager as PluginManager
    };
  });
}
