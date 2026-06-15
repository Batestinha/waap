import type { BotPlugin } from '../../platform/pluginRuntime/types';
import { insightsPlugin } from './insights';
import { moderationBasicPlugin } from './moderation-basic';
import { nlAssistantPlugin } from './nl-assistant';
import { onboardingRulesPlugin } from './onboarding-rules';
import { schedulerAnnouncementsPlugin } from './scheduler-announcements';

export const OFFICIAL_PLUGINS: BotPlugin[] = [
  moderationBasicPlugin,
  onboardingRulesPlugin,
  schedulerAnnouncementsPlugin,
  insightsPlugin,
  nlAssistantPlugin
];

export {
  insightsPlugin,
  moderationBasicPlugin,
  nlAssistantPlugin,
  onboardingRulesPlugin,
  schedulerAnnouncementsPlugin
};
