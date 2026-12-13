import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerAssistantCommands } from './commands';
import { createAssistantHooks } from './hooks';
import { ASSISTANT_ALLOWED_PERMISSION } from './accessPolicy';
import { assistantConfigSchema } from '../../../platform/nlAssistant';
import { assistantManifest } from './manifest';

export const nlAssistantPlugin: BotPlugin = {
  manifest: assistantManifest,
  authorizeAction({ action, groupMember, profileConfig }) {
    if (action !== ASSISTANT_ALLOWED_PERMISSION || !groupMember) return false;
    const settings = assistantConfigSchema.safeParse(profileConfig);
    return settings.success && settings.data.enabled && settings.data.access.allowScopeMemberMentions;
  },
  registerCommands: registerAssistantCommands,
  registerHooks: createAssistantHooks
};

export default nlAssistantPlugin;
