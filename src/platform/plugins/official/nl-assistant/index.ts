import type { BotPlugin } from '../../types';
import { registerAssistantCommands } from './commands';
import { createAssistantHooks } from './hooks';
import { assistantManifest } from './manifest';

export const nlAssistantPlugin: BotPlugin = {
  manifest: assistantManifest,
  registerCommands: registerAssistantCommands,
  registerHooks: createAssistantHooks
};

export default nlAssistantPlugin;
