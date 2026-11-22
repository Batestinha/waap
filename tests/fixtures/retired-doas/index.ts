import type { BotPlugin } from '../../../src/platform/pluginRuntime/types';
import { registerDoasAssistantTools } from './assistantTools';
import { registerDoasCommands } from './commands';
import { doasManifest } from './manifest';
import { registerDoasServices } from './service';

export const doasPlugin: BotPlugin = {
  manifest: doasManifest,
  registerCommands(context) {
    registerDoasCommands(context);
  },
  registerAssistantTools(context) {
    return registerDoasAssistantTools(context);
  },
  registerServices(context) {
    return registerDoasServices(context);
  }
};

export default doasPlugin;
