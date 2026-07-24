import { createControlDrivenPluginConfigSummarizer } from '../../../platform/nlAssistant';
import { doasControls } from '../doas/controls';
import { nlAssistantControls } from './controls';
import { piwigoGalleryControls } from '../piwigo-gallery/controls';

export const summarizeOfficialPluginConfig = createControlDrivenPluginConfigSummarizer([
  ...doasControls,
  ...nlAssistantControls,
  ...piwigoGalleryControls
]);
