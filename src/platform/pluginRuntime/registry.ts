import type { BotPlugin } from './types';
import type { PluginRuntimeSource } from './manager/pluginRuntimeLoader';
import {
  BUNDLED_OFFICIAL_PLUGINS,
  BUNDLED_OFFICIAL_PLUGIN_SOURCES,
  OFFICIAL_PLUGINS
} from '../../plugins/official';

export const DEFAULT_PLUGINS: BotPlugin[] = [];
export const DEFAULT_PLUGIN_SOURCES: PluginRuntimeSource[] = DEFAULT_PLUGINS.map((plugin) => ({
  plugin,
  packageDir: process.cwd()
}));

export const BUNDLED_PLUGINS: BotPlugin[] = [...DEFAULT_PLUGINS, ...BUNDLED_OFFICIAL_PLUGINS];
export const BUNDLED_PLUGIN_SOURCES: PluginRuntimeSource[] = [...DEFAULT_PLUGIN_SOURCES, ...BUNDLED_OFFICIAL_PLUGIN_SOURCES];

export const PLUGIN_MANIFESTS = BUNDLED_PLUGINS.map((plugin) => plugin.manifest);
export const OFFICIAL_PLUGIN_MANIFESTS = OFFICIAL_PLUGINS.map((plugin) => plugin.manifest);

export function getPluginManifest(pluginId: string) {
  return PLUGIN_MANIFESTS.find((manifest) => manifest.pluginId === pluginId);
}

export function getOfficialPluginManifest(pluginId: string) {
  return OFFICIAL_PLUGIN_MANIFESTS.find((manifest) => manifest.pluginId === pluginId);
}
