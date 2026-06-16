import type { BotPlugin } from '../../platform/pluginRuntime/types';
import { insightsControls } from './insights/controls';
import { insightsPlugin } from './insights';
import { moderationBasicControls } from './moderation-basic/controls';
import { moderationBasicPlugin } from './moderation-basic';
import { nlAssistantControls } from './nl-assistant/controls';
import { nlAssistantPlugin } from './nl-assistant';
import { onboardingRulesControls } from './onboarding-rules/controls';
import { onboardingRulesPlugin } from './onboarding-rules';
import { schedulerAnnouncementsControls } from './scheduler-announcements/controls';
import { schedulerAnnouncementsPlugin } from './scheduler-announcements';

export const OFFICIAL_PLUGINS: BotPlugin[] = [
  moderationBasicPlugin,
  onboardingRulesPlugin,
  schedulerAnnouncementsPlugin,
  insightsPlugin,
  nlAssistantPlugin
];

export const OFFICIAL_PLUGIN_CONTROLS = [
  ...moderationBasicControls,
  ...onboardingRulesControls,
  ...schedulerAnnouncementsControls,
  ...insightsControls,
  ...nlAssistantControls
];

export {
  insightsControls,
  insightsPlugin,
  moderationBasicControls,
  moderationBasicPlugin,
  nlAssistantControls,
  nlAssistantPlugin,
  onboardingRulesControls,
  onboardingRulesPlugin,
  schedulerAnnouncementsControls,
  schedulerAnnouncementsPlugin
};
