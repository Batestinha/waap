import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerInsightsCommands } from './commands';
import { createInsightsHooks } from './hooks';
import { insightsManifest } from './manifest';

export const insightsPlugin: BotPlugin = {
  manifest: insightsManifest,
  registerCommands(context) {
    registerInsightsCommands(context);
  },
  registerHooks(context) {
    return createInsightsHooks(context);
  }
};

export default insightsPlugin;
