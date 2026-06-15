import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerModerationCommands } from './commands';
import { createModerationHooks } from './hooks';
import { moderationManifest } from './manifest';

export const moderationBasicPlugin: BotPlugin = {
  manifest: moderationManifest,
  registerCommands: registerModerationCommands,
  registerHooks: createModerationHooks
};

export default moderationBasicPlugin;
