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
import { sendGroupHistoryPlugin } from '../.cache/official-plugin-tests/send-group-history/src';
import { sendGroupHistoryControls } from '../.cache/official-plugin-tests/send-group-history/src/controls';
import { communityPermanentMemberTagPlugin } from '../.cache/official-plugin-tests/community-permanent-member-tag/src';
import { communityPermanentMemberTagControls } from '../.cache/official-plugin-tests/community-permanent-member-tag/src/controls';
import { communitySubgroupsPlugin } from '../.cache/official-plugin-tests/community-subgroups/src';
import { communitySubgroupsControls } from '../.cache/official-plugin-tests/community-subgroups/src/controls';
import { eventsPlugin } from '../.cache/official-plugin-tests/community-events/src';
import { eventsControls } from '../.cache/official-plugin-tests/community-events/src/controls';
import { geocoderPlugin } from '../.cache/official-plugin-tests/geocoder/src';
import { geocoderControls } from '../.cache/official-plugin-tests/geocoder/src/controls';
import { piwigoGalleryPlugin } from '../.cache/official-plugin-tests/piwigo-gallery/src';
import { piwigoGalleryControls } from '../.cache/official-plugin-tests/piwigo-gallery/src/controls';
import { pollAssistantPlugin } from '../.cache/official-plugin-tests/poll-assistant/src';
import { pollAssistantControls } from '../.cache/official-plugin-tests/poll-assistant/src/controls';
import { weatherPlugin } from '../.cache/official-plugin-tests/weather/src';
import { weatherControls } from '../.cache/official-plugin-tests/weather/src/controls';
import { workspaceConnectorPlugin } from '../.cache/official-plugin-tests/workspace-connector/src';
import { workspaceConnectorControls } from '../.cache/official-plugin-tests/workspace-connector/src/controls';

export const OFFICIAL_CATALOG_PLUGINS = defineOfficialPlugins([
  addressBookSyncPlugin,
  sendGroupHistoryPlugin,
  communityPermanentMemberTagPlugin,
  communitySubgroupsPlugin,
  eventsPlugin,
  geocoderPlugin,
  piwigoGalleryPlugin,
  pollAssistantPlugin,
  weatherPlugin,
  workspaceConnectorPlugin
]);
export const OFFICIAL_CATALOG_PLUGIN_CONTROLS = [
  ...addressBookSyncControls,
  ...sendGroupHistoryControls,
  ...communityPermanentMemberTagControls,
  ...communitySubgroupsControls,
  ...eventsControls,
  ...geocoderControls,
  ...piwigoGalleryControls,
  ...pollAssistantControls,
  ...weatherControls,
  ...workspaceConnectorControls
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
