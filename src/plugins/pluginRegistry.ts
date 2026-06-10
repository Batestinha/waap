import type { BotPlugin } from './pluginTypes';

export const DEFAULT_PLUGINS: BotPlugin[] = [];

export const PLUGIN_MANIFESTS = DEFAULT_PLUGINS.map((plugin) => plugin.manifest);

export function getPluginManifest(pluginId: string) {
  return PLUGIN_MANIFESTS.find((manifest) => manifest.pluginId === pluginId);
}
