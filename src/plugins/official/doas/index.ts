import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerDoasCommands } from './commands';
import { doasManifest } from './manifest';

export const doasPlugin: BotPlugin = {
  manifest: doasManifest,
  registerCommands(context) {
    registerDoasCommands(context);
  }
};

export default doasPlugin;
