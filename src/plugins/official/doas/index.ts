import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerDoasAssistantTools } from './assistantTools';
import { registerDoasCommands } from './commands';
import { doasManifest } from './manifest';

export const doasPlugin: BotPlugin = {
  manifest: doasManifest,
  registerCommands(context) {
    registerDoasCommands(context);
  },
  registerAssistantTools(context) {
    return registerDoasAssistantTools(context);
  }
};

export default doasPlugin;
