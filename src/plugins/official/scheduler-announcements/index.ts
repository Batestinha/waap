import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerSchedulerCommands } from './commands';
import { createSchedulerHooks } from './hooks';
import { schedulerManifest } from './manifest';

export const schedulerAnnouncementsPlugin: BotPlugin = {
  manifest: schedulerManifest,
  registerCommands(context) {
    registerSchedulerCommands(context);
  },
  registerHooks(context) {
    return createSchedulerHooks(context);
  }
};

export default schedulerAnnouncementsPlugin;
