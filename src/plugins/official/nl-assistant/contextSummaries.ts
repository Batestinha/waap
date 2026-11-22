import { createControlDrivenPluginConfigSummarizer } from '../../../platform/nlAssistant';
import { nlAssistantControls } from './controls';

export const summarizeOfficialPluginConfig = createControlDrivenPluginConfigSummarizer([
  ...nlAssistantControls
]);
