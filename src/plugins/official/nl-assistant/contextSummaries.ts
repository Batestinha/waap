import { createControlDrivenPluginConfigSummarizer } from '../../../platform/nlAssistant';
import { doasControls } from '../doas/controls';
import { insightsControls } from '../insights/controls';
import { moderationBasicControls } from '../moderation-basic/controls';
import { nlAssistantControls } from './controls';
import { onboardingRulesControls } from '../onboarding-rules/controls';
import { piwigoGalleryControls } from '../piwigo-gallery/controls';
import { schedulerAnnouncementsControls } from '../scheduler-announcements/controls';

export const summarizeOfficialPluginConfig = createControlDrivenPluginConfigSummarizer([
  ...doasControls,
  ...insightsControls,
  ...moderationBasicControls,
  ...nlAssistantControls,
  ...onboardingRulesControls,
  ...piwigoGalleryControls,
  ...schedulerAnnouncementsControls
]);
