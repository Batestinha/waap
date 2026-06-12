import type { BotPlugin } from '../types';
import { insightsPlugin } from './insights';
import { moderationBasicPlugin } from './moderation-basic';
import { onboardingRulesPlugin } from './onboarding-rules';
import { schedulerAnnouncementsPlugin } from './scheduler-announcements';

export const OFFICIAL_PLUGINS: BotPlugin[] = [
  moderationBasicPlugin,
  onboardingRulesPlugin,
  schedulerAnnouncementsPlugin,
  insightsPlugin
];

export {
  insightsPlugin,
  moderationBasicPlugin,
  onboardingRulesPlugin,
  schedulerAnnouncementsPlugin
};
