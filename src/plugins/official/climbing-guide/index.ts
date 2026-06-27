import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerClimbingGuideCommands } from './commands';
import { climbingGuideManifest } from './manifest';

export const climbingGuidePlugin: BotPlugin = {
  manifest: climbingGuideManifest,
  registerCommands(context) {
    registerClimbingGuideCommands(context);
  }
};

export default climbingGuidePlugin;
