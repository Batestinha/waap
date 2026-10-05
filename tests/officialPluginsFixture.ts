// Pinned external source is prepared only for development/CI by npm run test:fixtures.
import { BUNDLED_OFFICIAL_PLUGINS, BUNDLED_OFFICIAL_PLUGIN_CONTROLS } from '../src/plugins/official';
import { defineOfficialPlugins } from '../src/plugins/official/languageCatalog';
import { registerPluginConfigControls } from '../src/platform/pluginRuntime/runtime/pluginConfigControls';
export { BUNDLED_OFFICIAL_PLUGINS } from '../src/plugins/official';
import { OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS as bundledInternalPaths } from '../src/plugins/official';
import { pluginPackageManifestSchema } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { pluginPackageControlDescriptors } from '../src/platform/operatorConsole/controlCatalog/pluginPackageControls';
import { addressBookSyncPlugin } from '../.cache/official-plugin-tests/address-book-sync/src';
import addressBookSyncPackage from '../.cache/official-plugin-tests/address-book-sync/wa-plugin.json';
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

// Installed hooks expose their console controls through package metadata. The
// extracted controls.ts helper predates the external installation boundary.
const addressBookPackage = pluginPackageManifestSchema.parse(addressBookSyncPackage);
const addressBookSyncControls = pluginPackageControlDescriptors({ pluginId: addressBookPackage.pluginId,
  pluginName: addressBookPackage.name, operatorConsole: addressBookPackage.operatorConsole });
export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS = [...bundledInternalPaths,
  ...addressBookPackage.operatorConsole.internalConfigPaths.map(entry => ({ pluginId: addressBookPackage.pluginId, ...entry }))];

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
];
export const OFFICIAL_PLUGINS = [...BUNDLED_OFFICIAL_PLUGINS, ...OFFICIAL_CATALOG_PLUGINS];
export const OFFICIAL_PLUGIN_CONTROLS = [...BUNDLED_OFFICIAL_PLUGIN_CONTROLS, ...OFFICIAL_CATALOG_PLUGIN_CONTROLS];
for (const plugin of OFFICIAL_CATALOG_PLUGINS) registerPluginConfigControls(plugin.manifest, OFFICIAL_CATALOG_PLUGIN_CONTROLS);
