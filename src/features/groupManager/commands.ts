import { ManagementMode, ScopeKind } from '@prisma/client';
import type { CommandRouter } from '../../router/commandRouter';
import type { GroupManager } from './groupManager';

export function registerGroupCommands(router: CommandRouter, groups: GroupManager): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'either_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    featureId: 'groups.core',
    auditAction: 'group.admin'
  };

  router.register('gm', 'discover', admin, async ({ transport }) => {
    const discovered = await groups.discover(transport);
    return {
      handled: true,
      text: discovered.length > 0 ? discovered.map((group) => `${group.displayName} (${group.chatId})`).join('\n') : 'No groups discovered.'
    };
  });

  router.register('gm', 'add-group', { ...admin, interaction: 'group_same_chat' }, async ({ message, transport }) => {
    if (message.context !== 'group') {
      return { handled: true, text: 'Run /gm add-group from the group to enroll.' };
    }
    const scopeId = await groups.addCurrentGroup(message.senderWid, message.chatId, message.chatId);
    await groups.syncCurrentGroupMembers(message.chatId, transport);
    return { handled: true, text: `Group enrolled with scope ${scopeId}.` };
  });

  router.register('gm', 'new-scope', admin, async ({ message, command }) => {
    const kind = command.args[0] as ScopeKind | undefined;
    const name = command.args.slice(1).join(' ');
    if (!kind || !Object.values(ScopeKind).includes(kind) || !name) {
      return { handled: true, text: `Usage: /gm new-scope ${Object.values(ScopeKind).join('|')} Name` };
    }
    const scopeId = await groups.newScope(message.senderWid, kind, name);
    return { handled: true, text: `Scope created: ${scopeId}` };
  });

  router.register('gm', 'attach', admin, async ({ command, message, scopeId }) => {
    const targetScopeId = command.args[0] ?? scopeId;
    const chatId = command.args[1] ?? message.chatId;
    if (!targetScopeId) {
      return { handled: true, text: 'Usage: /gm attach scopeId [chatId]' };
    }
    await groups.attach(targetScopeId, chatId);
    return { handled: true, text: `Attached ${chatId} to ${targetScopeId}.` };
  });

  router.register('gm', 'detach', admin, async ({ command, message, scopeId }) => {
    const targetScopeId = command.args[0] ?? scopeId;
    const chatId = command.args[1] ?? message.chatId;
    if (!targetScopeId) {
      return { handled: true, text: 'Usage: /gm detach scopeId [chatId]' };
    }
    const count = await groups.detach(targetScopeId, chatId);
    return { handled: true, text: `Detached ${count} group link(s).` };
  });

  router.register('gm', 'mode', { ...admin, interaction: 'group_same_chat' }, async ({ command, message }) => {
    const mode = command.args[0] as ManagementMode | undefined;
    if (!mode || !Object.values(ManagementMode).includes(mode)) {
      return { handled: true, text: `Usage: /gm mode ${Object.values(ManagementMode).join('|')}` };
    }
    await groups.setMode(message.chatId, mode);
    return { handled: true, text: `Management mode set to ${mode}.` };
  });

  router.register('gm', 'health', { ...admin, interaction: 'group_same_chat' }, async ({ message, transport }) => ({
    handled: true,
    text: await groups.health(message.chatId, transport)
  }));

  router.register('gm', 'leave', { ...admin, interaction: 'group_same_chat', dangerous: true }, async ({ message }) => {
    await groups.markLeft(message.chatId);
    return { handled: true, text: 'Group marked LEFT. Adapter leave is intentionally not automatic in the MVP.' };
  });
}
