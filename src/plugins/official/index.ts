import type { BotPlugin } from '../../platform/pluginRuntime/types';
import type { PluginRuntimeSource } from '../../platform/pluginRuntime/manager/pluginRuntimeLoader';
import type { PluginConfigInternalPath } from '../../platform/operatorConsole/controlCatalog/pluginControlCoverage';
import type { ControlDescriptor } from '../../platform/operatorConsole/controlCatalog/types';

// Official plugins are installed through WAAPS. Never recreate an installation on startup.
export const BUNDLED_OFFICIAL_PLUGINS: BotPlugin[] = [];
export const BUNDLED_OFFICIAL_PLUGIN_SOURCES: PluginRuntimeSource[] = [];
export const BUNDLED_OFFICIAL_PLUGIN_CONTROLS: ControlDescriptor[] = [];
export const OFFICIAL_PLUGINS = BUNDLED_OFFICIAL_PLUGINS;
export const OFFICIAL_PLUGIN_SOURCES = BUNDLED_OFFICIAL_PLUGIN_SOURCES;
export const OFFICIAL_PLUGIN_CONTROLS = BUNDLED_OFFICIAL_PLUGIN_CONTROLS;
export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS: PluginConfigInternalPath[] = [];
