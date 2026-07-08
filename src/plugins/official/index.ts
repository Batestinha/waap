import type { BotPlugin } from '../../platform/pluginRuntime/types';
import type { PluginConfigInternalPath } from '../../platform/operatorConsole/controlCatalog/pluginControlCoverage';
import { defineOfficialPlugins } from './languageCatalog';
import { archiveHistoryOnJoinControls } from './archive-history-on-join/controls';
import { archiveHistoryOnJoinPlugin } from './archive-history-on-join';
import { climbingGuideControls } from './climbing-guide/controls';
import { climbingGuidePlugin } from './climbing-guide';
import { communitySubgroupsControls } from './community-subgroups/controls';
import { communitySubgroupsPlugin } from './community-subgroups';
import { doasControls } from './doas/controls';
import { doasPlugin } from './doas';
import { eventsControls } from './events/controls';
import { eventsPlugin } from './events';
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

export const OFFICIAL_PLUGINS: BotPlugin[] = defineOfficialPlugins([
  moderationBasicPlugin,
  onboardingRulesPlugin,
  archiveHistoryOnJoinPlugin,
  schedulerAnnouncementsPlugin,
  communitySubgroupsPlugin,
  doasPlugin,
  eventsPlugin,
  piwigoGalleryPlugin,
  climbingGuidePlugin,
  insightsPlugin,
  nlAssistantPlugin
]);

export const OFFICIAL_CATALOG_PLUGINS: BotPlugin[] = [
  archiveHistoryOnJoinPlugin,
  communitySubgroupsPlugin,
  eventsPlugin,
  piwigoGalleryPlugin,
  climbingGuidePlugin
];

export const BUNDLED_OFFICIAL_PLUGINS: BotPlugin[] = OFFICIAL_PLUGINS.filter((plugin) =>
  !OFFICIAL_CATALOG_PLUGINS.some((catalogPlugin) => catalogPlugin.manifest.pluginId === plugin.manifest.pluginId)
);

export const OFFICIAL_PLUGIN_CONTROLS = [
  ...moderationBasicControls,
  ...onboardingRulesControls,
  ...archiveHistoryOnJoinControls,
  ...schedulerAnnouncementsControls,
  ...communitySubgroupsControls,
  ...doasControls,
  ...eventsControls,
  ...piwigoGalleryControls,
  ...climbingGuideControls,
  ...insightsControls,
  ...nlAssistantControls
];

export const OFFICIAL_CATALOG_PLUGIN_CONTROLS = [
  ...archiveHistoryOnJoinControls,
  ...communitySubgroupsControls,
  ...eventsControls,
  ...piwigoGalleryControls,
  ...climbingGuideControls
];

export const BUNDLED_OFFICIAL_PLUGIN_CONTROLS = OFFICIAL_PLUGIN_CONTROLS.filter((control) =>
  !OFFICIAL_CATALOG_PLUGIN_CONTROLS.some((catalogControl) => catalogControl.id === control.id)
);

export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS: PluginConfigInternalPath[] = [
  {
    pluginId: 'official.events',
    path: 'calendar.subscriptionToken',
    reason: 'Calendar subscription tokens are generated and rotated through the scoped calendar endpoint.'
  }
];

export {
  archiveHistoryOnJoinControls,
  archiveHistoryOnJoinPlugin,
  climbingGuideControls,
  climbingGuidePlugin,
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
  schedulerAnnouncementsPlugin
};
