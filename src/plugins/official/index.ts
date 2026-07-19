import path from 'node:path';
import type { BotPlugin } from '../../platform/pluginRuntime/types';
import type { PluginRuntimeSource } from '../../platform/pluginRuntime/manager/pluginRuntimeLoader';
import type { PluginConfigInternalPath } from '../../platform/operatorConsole/controlCatalog/pluginControlCoverage';
import { defineOfficialPlugins } from './languageCatalog';
import { addressBookSyncControls } from './address-book-sync/controls';
import { addressBookSyncPlugin } from './address-book-sync';
import { sendGroupHistoryControls } from './send-group-history/controls';
import { sendGroupHistoryPlugin } from './send-group-history';
import { climbingGuideControls } from './climbing-guide/controls';
import { climbingGuidePlugin } from './climbing-guide';
import { communityPermanentMemberTagControls } from './community-permanent-member-tag/controls';
import { communityPermanentMemberTagPlugin } from './community-permanent-member-tag';
import { communitySubgroupsControls } from './community-subgroups/controls';
import { communitySubgroupsPlugin } from './community-subgroups';
import { doasControls } from './doas/controls';
import { doasPlugin } from './doas';
import { eventsControls } from './community-events/controls';
import { eventsPlugin } from './community-events';
import { insightsControls } from './insights/controls';
import { insightsPlugin } from './insights';
import { moderationBasicControls } from './moderation-basic/controls';
import { moderationBasicPlugin } from './moderation-basic';
import { nlAssistantControls } from './nl-assistant/controls';
import { nlAssistantPlugin } from './nl-assistant';
import { onboardingRulesControls } from './onboarding-rules/controls';
import { onboardingRulesPlugin } from './onboarding-rules';
import { piwigoGalleryControls } from './piwigo-gallery/controls';
import { piwigoGalleryPlugin } from './piwigo-gallery';
import { schedulerAnnouncementsControls } from './scheduler-announcements/controls';
import { schedulerAnnouncementsPlugin } from './scheduler-announcements';
import { weatherControls } from './weather/controls';
import { weatherPlugin } from './weather';

const OFFICIAL_PLUGIN_SOURCE_ENTRIES = [
  officialPluginSource(moderationBasicPlugin, 'moderation-basic'),
  officialPluginSource(onboardingRulesPlugin, 'onboarding-rules'),
  officialPluginSource(addressBookSyncPlugin, 'address-book-sync'),
  officialPluginSource(sendGroupHistoryPlugin, 'send-group-history'),
  officialPluginSource(schedulerAnnouncementsPlugin, 'scheduler-announcements'),
  officialPluginSource(communityPermanentMemberTagPlugin, 'community-permanent-member-tag'),
  officialPluginSource(communitySubgroupsPlugin, 'community-subgroups'),
  officialPluginSource(doasPlugin, 'doas'),
  officialPluginSource(eventsPlugin, 'community-events'),
  officialPluginSource(piwigoGalleryPlugin, 'piwigo-gallery'),
  officialPluginSource(climbingGuidePlugin, 'climbing-guide'),
  officialPluginSource(insightsPlugin, 'insights'),
  officialPluginSource(nlAssistantPlugin, 'nl-assistant'),
  officialPluginSource(weatherPlugin, 'weather')
];

export const OFFICIAL_PLUGINS: BotPlugin[] = defineOfficialPlugins(OFFICIAL_PLUGIN_SOURCE_ENTRIES.map((source) => source.plugin));
export const OFFICIAL_PLUGIN_SOURCES: PluginRuntimeSource[] = OFFICIAL_PLUGIN_SOURCE_ENTRIES;

export const OFFICIAL_CATALOG_PLUGINS: BotPlugin[] = [
  addressBookSyncPlugin,
  sendGroupHistoryPlugin,
  communitySubgroupsPlugin,
  eventsPlugin,
  piwigoGalleryPlugin,
  climbingGuidePlugin
];
export const OFFICIAL_CATALOG_PLUGIN_SOURCES: PluginRuntimeSource[] = officialPluginSourcesFor(OFFICIAL_CATALOG_PLUGINS);

export const BUNDLED_OFFICIAL_PLUGINS: BotPlugin[] = OFFICIAL_PLUGINS.filter((plugin) =>
  !OFFICIAL_CATALOG_PLUGINS.some((catalogPlugin) => catalogPlugin.manifest.pluginId === plugin.manifest.pluginId)
);
export const BUNDLED_OFFICIAL_PLUGIN_SOURCES: PluginRuntimeSource[] = officialPluginSourcesFor(BUNDLED_OFFICIAL_PLUGINS);

export const OFFICIAL_PLUGIN_CONTROLS = [
  ...moderationBasicControls,
  ...onboardingRulesControls,
  ...addressBookSyncControls,
  ...sendGroupHistoryControls,
  ...schedulerAnnouncementsControls,
  ...communityPermanentMemberTagControls,
  ...communitySubgroupsControls,
  ...doasControls,
  ...eventsControls,
  ...piwigoGalleryControls,
  ...climbingGuideControls,
  ...insightsControls,
  ...nlAssistantControls,
  ...weatherControls
];

export const OFFICIAL_CATALOG_PLUGIN_CONTROLS = [
  ...addressBookSyncControls,
  ...sendGroupHistoryControls,
  ...communitySubgroupsControls,
  ...eventsControls,
  ...piwigoGalleryControls,
  ...climbingGuideControls
];

export const BUNDLED_OFFICIAL_PLUGIN_CONTROLS = OFFICIAL_PLUGIN_CONTROLS.filter((control) =>
  !OFFICIAL_CATALOG_PLUGIN_CONTROLS.some((catalogControl) => catalogControl.id === control.id)
);

export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS: PluginConfigInternalPath[] = [{
  pluginId: 'official.piwigo-gallery',
  path: 'accountProfileUrl',
  reason: 'Legacy scoped profile URL; new deployments use PIWIGO_GALLERY_ACCOUNT_PROFILE_URL as a deployment-level invariant.'
}];

function officialPluginSource(plugin: BotPlugin, directory: string): PluginRuntimeSource {
  return {
    plugin,
    packageDir: path.join(process.cwd(), 'src/plugins/official', directory)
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
  climbingGuideControls,
  climbingGuidePlugin,
  communityPermanentMemberTagControls,
  communityPermanentMemberTagPlugin,
  communitySubgroupsControls,
  communitySubgroupsPlugin,
  doasControls,
  doasPlugin,
  eventsControls,
  eventsPlugin,
  insightsControls,
  insightsPlugin,
  moderationBasicControls,
  moderationBasicPlugin,
  nlAssistantControls,
  nlAssistantPlugin,
  onboardingRulesControls,
  onboardingRulesPlugin,
  piwigoGalleryControls,
  piwigoGalleryPlugin,
  schedulerAnnouncementsControls,
  schedulerAnnouncementsPlugin,
  weatherControls,
  weatherPlugin
};
