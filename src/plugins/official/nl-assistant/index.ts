import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerAssistantCommands } from './commands';
import { createAssistantHooks } from './hooks';
import { ASSISTANT_ALLOWED_PERMISSION } from './accessPolicy';
import { assistantConfigSchema } from '../../../platform/nlAssistant';
import { assistantManifest } from './manifest';

export const nlAssistantPlugin: BotPlugin = {
  manifest: assistantManifest,
  authorizeAction({ action, scopeId, actorIdentityId, scopeMember, profileConfig }) {
    if (action !== ASSISTANT_ALLOWED_PERMISSION || !scopeMember) return false;
    const settings = assistantConfigSchema.safeParse(profileConfig);
    if (!settings.success || !settings.data.enabled) return false;
    const access = settings.data.access;
    const units = access.allowedPeopleByUnit;
    if (!units || !Object.hasOwn(units, scopeId)) return access.allowScopeMemberMentions;
    const people = units[scopeId]!;
    if (!Object.hasOwn(people, actorIdentityId)) return false;
    const expiry = people[actorIdentityId];
    return expiry === null || (expiry !== undefined && expiry > Date.now());
  },
  registerCommands: registerAssistantCommands,
  registerHooks: createAssistantHooks
};

export default nlAssistantPlugin;
