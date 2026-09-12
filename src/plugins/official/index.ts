import path from 'node:path';
import { registerPluginConfigControls } from '../../platform/pluginRuntime/runtime/pluginConfigControls';
import type { BotPlugin } from '../../platform/pluginRuntime/types';
import type { PluginRuntimeSource } from '../../platform/pluginRuntime/manager/pluginRuntimeLoader';
import type { PluginConfigInternalPath } from '../../platform/operatorConsole/controlCatalog/pluginControlCoverage';
import { defineOfficialPlugins } from './languageCatalog';
import { addressBookSyncControls } from './address-book-sync/controls';
import { addressBookSyncPlugin } from './address-book-sync';
import { sendGroupHistoryControls } from './send-group-history/controls';
import { sendGroupHistoryPlugin } from './send-group-history';
import { communityPermanentMemberTagControls } from './community-permanent-member-tag/controls';
import { communityPermanentMemberTagPlugin } from './community-permanent-member-tag';
import { communitySubgroupsControls } from './community-subgroups/controls';
import { communitySubgroupsPlugin } from './community-subgroups';
import { doasControls } from './doas/controls';
import { doasPlugin } from './doas';
import { eventsControls } from './community-events/controls';
import { eventsPlugin } from './community-events';
import { geocoderControls } from './geocoder/controls';
import { geocoderPlugin } from './geocoder';
import { nlAssistantControls } from './nl-assistant/controls';
import { nlAssistantPlugin } from './nl-assistant';
import { piwigoGalleryControls } from './piwigo-gallery/controls';
import { piwigoGalleryPlugin } from './piwigo-gallery';
import { pollAssistantControls } from './poll-assistant/controls';
import { pollAssistantPlugin } from './poll-assistant';
import { weatherControls } from './weather/controls';
import { weatherPlugin } from './weather';
import { workspaceConnectorControls } from './workspace-connector/controls';
import { workspaceConnectorPlugin } from './workspace-connector';

const OFFICIAL_PLUGIN_SOURCE_ENTRIES = [
  officialPluginSource(addressBookSyncPlugin, 'address-book-sync'),
  officialPluginSource(sendGroupHistoryPlugin, 'send-group-history'),
  officialPluginSource(communityPermanentMemberTagPlugin, 'community-permanent-member-tag'),
  officialPluginSource(communitySubgroupsPlugin, 'community-subgroups'),
  officialPluginSource(doasPlugin, 'doas'),
  officialPluginSource(eventsPlugin, 'community-events'),
  officialPluginSource(geocoderPlugin, 'geocoder'),
  officialPluginSource(piwigoGalleryPlugin, 'piwigo-gallery'),
  officialPluginSource(pollAssistantPlugin, 'poll-assistant'),
  officialPluginSource(nlAssistantPlugin, 'nl-assistant'),
  officialPluginSource(weatherPlugin, 'weather'),
  officialPluginSource(workspaceConnectorPlugin, 'workspace-connector')
];

export const OFFICIAL_PLUGINS: BotPlugin[] = defineOfficialPlugins(OFFICIAL_PLUGIN_SOURCE_ENTRIES.map((source) => source.plugin));
export const OFFICIAL_PLUGIN_SOURCES: PluginRuntimeSource[] = OFFICIAL_PLUGIN_SOURCE_ENTRIES;

export const OFFICIAL_CATALOG_PLUGINS: BotPlugin[] = [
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
];
export const OFFICIAL_CATALOG_PLUGIN_SOURCES: PluginRuntimeSource[] = officialPluginSourcesFor(OFFICIAL_CATALOG_PLUGINS);

export const BUNDLED_OFFICIAL_PLUGINS: BotPlugin[] = OFFICIAL_PLUGINS.filter((plugin) =>
  !OFFICIAL_CATALOG_PLUGINS.some((catalogPlugin) => catalogPlugin.manifest.pluginId === plugin.manifest.pluginId)
);
export const BUNDLED_OFFICIAL_PLUGIN_SOURCES: PluginRuntimeSource[] = officialPluginSourcesFor(BUNDLED_OFFICIAL_PLUGINS);

export const OFFICIAL_PLUGIN_CONTROLS = [
  ...addressBookSyncControls,
  ...sendGroupHistoryControls,
  ...communityPermanentMemberTagControls,
  ...communitySubgroupsControls,
  ...doasControls,
  ...eventsControls,
  ...geocoderControls,
  ...piwigoGalleryControls,
  ...pollAssistantControls,
  ...nlAssistantControls,
  ...weatherControls,
  ...workspaceConnectorControls
];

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

export const BUNDLED_OFFICIAL_PLUGIN_CONTROLS = OFFICIAL_PLUGIN_CONTROLS.filter((control) =>
  !OFFICIAL_CATALOG_PLUGIN_CONTROLS.some((catalogControl) => catalogControl.id === control.id)
);

export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS: PluginConfigInternalPath[] = [];

for (const plugin of OFFICIAL_PLUGINS) registerPluginConfigControls(plugin.manifest, OFFICIAL_PLUGIN_CONTROLS);

function officialPluginSource(plugin: BotPlugin, directory: string): PluginRuntimeSource {
  return {
    plugin,
    packageDir: path.join(process.cwd(), 'src/plugins/official', directory),
    lifecycleAuthority: 'platform'
  };
}

function officialPluginSourcesFor(plugins: BotPlugin[]): PluginRuntimeSource[] {
  const pluginIds = new Set(plugins.map((plugin) => plugin.manifest.pluginId));
  return OFFICIAL_PLUGIN_SOURCE_ENTRIES.filter((source) => pluginIds.has(source.plugin.manifest.pluginId));
}

export {
  addressBookSyncControls,
  addressBookSyncPlugin,
  sendGroupHistoryControls,
  sendGroupHistoryPlugin,
  communityPermanentMemberTagControls,
  communityPermanentMemberTagPlugin,
  communitySubgroupsControls,
  communitySubgroupsPlugin,
  doasControls,
  doasPlugin,
  eventsControls,
  eventsPlugin,
  geocoderControls,
  geocoderPlugin,
  nlAssistantControls,
  nlAssistantPlugin,
  piwigoGalleryControls,
  piwigoGalleryPlugin,
  pollAssistantControls,
  pollAssistantPlugin,
  weatherControls,
  weatherPlugin,
  workspaceConnectorControls,
  workspaceConnectorPlugin
};
