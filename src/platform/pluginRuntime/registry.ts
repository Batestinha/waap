import type { BotPlugin } from './types';
import { OFFICIAL_PLUGINS } from '../../plugins/official';

export const DEFAULT_PLUGINS: BotPlugin[] = [];

export const BUNDLED_PLUGINS: BotPlugin[] = [...DEFAULT_PLUGINS, ...OFFICIAL_PLUGINS];

export const PLUGIN_MANIFESTS = BUNDLED_PLUGINS.map((plugin) => plugin.manifest);

export function getPluginManifest(pluginId: string) {
  return PLUGIN_MANIFESTS.find((manifest) => manifest.pluginId === pluginId);
}
