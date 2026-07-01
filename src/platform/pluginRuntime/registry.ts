import type { BotPlugin } from './types';
import { BUNDLED_OFFICIAL_PLUGINS, OFFICIAL_PLUGINS } from '../../plugins/official';

export const DEFAULT_PLUGINS: BotPlugin[] = [];

export const BUNDLED_PLUGINS: BotPlugin[] = [...DEFAULT_PLUGINS, ...BUNDLED_OFFICIAL_PLUGINS];

export const PLUGIN_MANIFESTS = BUNDLED_PLUGINS.map((plugin) => plugin.manifest);
export const OFFICIAL_PLUGIN_MANIFESTS = OFFICIAL_PLUGINS.map((plugin) => plugin.manifest);

export function getPluginManifest(pluginId: string) {
  return PLUGIN_MANIFESTS.find((manifest) => manifest.pluginId === pluginId);
}

export function getOfficialPluginManifest(pluginId: string) {
  return OFFICIAL_PLUGIN_MANIFESTS.find((manifest) => manifest.pluginId === pluginId);
}
