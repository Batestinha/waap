import path from 'node:path';
import { registerPluginConfigControls } from '../../platform/pluginRuntime/runtime/pluginConfigControls';
import type { BotPlugin } from '../../platform/pluginRuntime/types';
import type { PluginRuntimeSource } from '../../platform/pluginRuntime/manager/pluginRuntimeLoader';
import type { PluginConfigInternalPath } from '../../platform/operatorConsole/controlCatalog/pluginControlCoverage';
import { operationPermissionDescriptors } from '../../platform/operatorConsole/controlCatalog/installedPluginPanels';
import { defineOfficialPlugins } from './languageCatalog';
import { nlAssistantControls } from './nl-assistant/controls';
import { nlAssistantPlugin } from './nl-assistant';

// Optional official plugins are installed from WABS. Only these platform features are bundled.
export const BUNDLED_OFFICIAL_PLUGINS: BotPlugin[] = defineOfficialPlugins([nlAssistantPlugin]);
export const BUNDLED_OFFICIAL_PLUGIN_SOURCES: PluginRuntimeSource[] = BUNDLED_OFFICIAL_PLUGINS.map(plugin => ({
  plugin,
  packageDir: path.join(process.cwd(), 'src/plugins/official', plugin.manifest.pluginId.slice('official.'.length)),
  lifecycleAuthority: 'platform'
}));
export const BUNDLED_OFFICIAL_PLUGIN_CONTROLS = [...nlAssistantControls, ...operationPermissionDescriptors(nlAssistantPlugin.manifest)];
export const OFFICIAL_PLUGINS = BUNDLED_OFFICIAL_PLUGINS;
export const OFFICIAL_PLUGIN_SOURCES = BUNDLED_OFFICIAL_PLUGIN_SOURCES;
export const OFFICIAL_PLUGIN_CONTROLS = BUNDLED_OFFICIAL_PLUGIN_CONTROLS;
// Bundled plugins have no config paths without a control. (The Poll Assistant marker that lived here is a test
// fixture detail: tests/officialPluginsFixture.ts.)
export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS: PluginConfigInternalPath[] = [
  {
    pluginId: 'official.nl-assistant',
    path: 'requireConfirmation',
    reason: 'No assistant tool asks for this confirmation any more: tasks always confirm their complete proposal. Kept so saved settings stay valid.'
  }
];
for (const plugin of BUNDLED_OFFICIAL_PLUGINS) registerPluginConfigControls(plugin.manifest, BUNDLED_OFFICIAL_PLUGIN_CONTROLS);
export { nlAssistantControls, nlAssistantPlugin };
