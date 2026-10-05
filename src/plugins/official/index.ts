import path from 'node:path';
import { registerPluginConfigControls } from '../../platform/pluginRuntime/runtime/pluginConfigControls';
import type { BotPlugin } from '../../platform/pluginRuntime/types';
import type { PluginRuntimeSource } from '../../platform/pluginRuntime/manager/pluginRuntimeLoader';
import type { PluginConfigInternalPath } from '../../platform/operatorConsole/controlCatalog/pluginControlCoverage';
import { defineOfficialPlugins } from './languageCatalog';
import { doasControls } from './doas/controls';
import { doasPlugin } from './doas';
import { nlAssistantControls } from './nl-assistant/controls';
import { nlAssistantPlugin } from './nl-assistant';

// Optional official plugins are installed from WABS. Only these platform features are bundled.
export const BUNDLED_OFFICIAL_PLUGINS: BotPlugin[] = defineOfficialPlugins([doasPlugin, nlAssistantPlugin]);
export const BUNDLED_OFFICIAL_PLUGIN_SOURCES: PluginRuntimeSource[] = BUNDLED_OFFICIAL_PLUGINS.map(plugin => ({
  plugin,
  packageDir: path.join(process.cwd(), 'src/plugins/official', plugin.manifest.pluginId.slice('official.'.length)),
  lifecycleAuthority: 'platform'
}));
export const BUNDLED_OFFICIAL_PLUGIN_CONTROLS = [...doasControls, ...nlAssistantControls];
export const OFFICIAL_PLUGINS = BUNDLED_OFFICIAL_PLUGINS;
export const OFFICIAL_PLUGIN_SOURCES = BUNDLED_OFFICIAL_PLUGIN_SOURCES;
export const OFFICIAL_PLUGIN_CONTROLS = BUNDLED_OFFICIAL_PLUGIN_CONTROLS;
export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS: PluginConfigInternalPath[] = [
  {
    pluginId: 'official.poll-assistant',
    path: 'messages.templateVersion',
    reason: 'Poll Assistant owns this literal migration marker for its message-template schema.'
  }
];
for (const plugin of BUNDLED_OFFICIAL_PLUGINS) registerPluginConfigControls(plugin.manifest, BUNDLED_OFFICIAL_PLUGIN_CONTROLS);
export { doasControls, doasPlugin, nlAssistantControls, nlAssistantPlugin };
