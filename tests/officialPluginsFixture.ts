import { historicalManifest } from './fixtures/historicalHost';
// Pinned external source is prepared only for development/CI by npm run test:fixtures.
import { nlAssistantControls } from '../.cache/official-plugin-tests/legacy-assistant/controls';
import { nlAssistantPlugin } from '../.cache/official-plugin-tests/legacy-assistant';
import { readFileSync } from 'node:fs';
import { BUNDLED_OFFICIAL_PLUGINS, BUNDLED_OFFICIAL_PLUGIN_CONTROLS, OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS as bundledInternalPaths } from '../src/plugins/official';
import { defineOfficialPlugins } from '../src/plugins/official/languageCatalog';
import { registerPluginConfigControls } from '../src/platform/pluginRuntime/runtime/pluginConfigControls';
export { BUNDLED_OFFICIAL_PLUGINS } from '../src/plugins/official';
import { addressBookSyncPlugin } from '../.cache/official-plugin-tests/address-book-sync/src';
import { addressBookSyncControls } from '../.cache/official-plugin-tests/address-book-sync/src/controls';
import { geocoderPlugin } from '../.cache/official-plugin-tests/geocoder/src';
import { geocoderControls } from '../.cache/official-plugin-tests/geocoder/src/controls';
import { piwigoGalleryPlugin } from '../.cache/official-plugin-tests/piwigo-gallery/src';
import { piwigoGalleryControls } from '../.cache/official-plugin-tests/piwigo-gallery/src/controls';
import { pollAssistantPlugin } from '../.cache/official-plugin-tests/poll-assistant/src';
import { pollAssistantControls } from '../.cache/official-plugin-tests/poll-assistant/src/controls';
import { weatherPlugin } from '../.cache/official-plugin-tests/weather/src';
import { weatherControls } from '../.cache/official-plugin-tests/weather/src/controls';

export const HISTORICAL_CATALOG_SOURCES = [
  addressBookSyncPlugin,
  geocoderPlugin,
  piwigoGalleryPlugin,
  pollAssistantPlugin,
  weatherPlugin,
];

// Catalog checks consume decoded metadata. They never register an old provider
// as an executable 0.4 host plugin.
export const OFFICIAL_CATALOG_PLUGINS = defineOfficialPlugins(
  HISTORICAL_CATALOG_SOURCES.map(source => ({ manifest: historicalManifest(source.manifest) }))
);
export const OFFICIAL_CATALOG_PLUGIN_CONTROLS = [
  ...addressBookSyncControls,
  ...geocoderControls,
  ...piwigoGalleryControls,
  ...pollAssistantControls,
  ...weatherControls,
].map(control => ({
  ...control,
  plane: control.plane === 'plugin-scope-config' ? 'plugin-profile-config' as const : control.plane,
  storage: control.storage.kind === 'plugin-scope-config'
    ? { ...control.storage, kind: 'plugin-profile-config' as const } : control.storage
}));
export const OFFICIAL_PLUGINS = [...BUNDLED_OFFICIAL_PLUGINS, nlAssistantPlugin, ...OFFICIAL_CATALOG_PLUGINS];
export const OFFICIAL_PLUGIN_CONTROLS = [...BUNDLED_OFFICIAL_PLUGIN_CONTROLS, ...nlAssistantControls, ...OFFICIAL_CATALOG_PLUGIN_CONTROLS];
for (const plugin of OFFICIAL_CATALOG_PLUGINS) registerPluginConfigControls(plugin.manifest, OFFICIAL_CATALOG_PLUGIN_CONTROLS);

export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS = [...new Map([...bundledInternalPaths,
  { pluginId: 'official.nl-assistant', path: 'requireConfirmation', reason: 'Command-only confirmation policy in the archived assistant' },
  ...OFFICIAL_CATALOG_PLUGINS.flatMap(plugin => {
  const metadata = JSON.parse(readFileSync(`.cache/official-plugin-tests/${plugin.manifest.pluginId.replace(/^official\./, '')}/wa-plugin.json`, 'utf8'));
  return (metadata.operatorConsole.internalConfigPaths ?? []).map((entry: { path: string; reason: string }) => ({ pluginId: plugin.manifest.pluginId, ...entry }));
})].map(entry => [`${entry.pluginId}:${entry.path}`, entry])).values()];
