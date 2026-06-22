import type { BotPlugin } from '../../platform/pluginRuntime/types';
import type { PluginConfigInternalPath } from '../../platform/operatorConsole/controlCatalog/pluginControlCoverage';
import { communityPublisherControls } from './community-publisher/controls';
import { communityPublisherPlugin } from './community-publisher';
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

export const OFFICIAL_PLUGINS: BotPlugin[] = [
  moderationBasicPlugin,
  onboardingRulesPlugin,
  schedulerAnnouncementsPlugin,
  communityPublisherPlugin,
  piwigoGalleryPlugin,
  insightsPlugin,
  nlAssistantPlugin
];

export const OFFICIAL_CATALOG_PLUGINS: BotPlugin[] = [
  communityPublisherPlugin,
  piwigoGalleryPlugin
];

export const BUNDLED_OFFICIAL_PLUGINS: BotPlugin[] = OFFICIAL_PLUGINS.filter((plugin) =>
  !OFFICIAL_CATALOG_PLUGINS.some((catalogPlugin) => catalogPlugin.manifest.pluginId === plugin.manifest.pluginId)
);

export const OFFICIAL_PLUGIN_CONTROLS = [
  ...moderationBasicControls,
  ...onboardingRulesControls,
  ...schedulerAnnouncementsControls,
  ...communityPublisherControls,
  ...piwigoGalleryControls,
  ...insightsControls,
  ...nlAssistantControls
];

export const OFFICIAL_CATALOG_PLUGIN_CONTROLS = [
  ...communityPublisherControls,
  ...piwigoGalleryControls
];

export const BUNDLED_OFFICIAL_PLUGIN_CONTROLS = OFFICIAL_PLUGIN_CONTROLS.filter((control) =>
  !OFFICIAL_CATALOG_PLUGIN_CONTROLS.some((catalogControl) => catalogControl.id === control.id)
);

export const OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS: PluginConfigInternalPath[] = [];

export {
  communityPublisherControls,
  communityPublisherPlugin,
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
