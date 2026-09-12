import { createControlDrivenPluginConfigSummarizer } from '../../../platform/nlAssistant';
import { doasControls } from '../doas/controls';
import { nlAssistantControls } from './controls';

export const summarizeOfficialPluginConfig = createControlDrivenPluginConfigSummarizer([
  ...doasControls,
  ...nlAssistantControls
]);
