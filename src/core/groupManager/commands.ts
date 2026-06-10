import { ManagementMode, ScopeKind } from '@prisma/client';
import type { CommandRouter } from '../../router/commandRouter';
import type { GroupManager } from './groupManager';

export function registerGroupCommands(router: CommandRouter, groups: GroupManager): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'either_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    auditAction: 'group.admin'
  };

  router.register('gm', 'discover', {
    ...admin,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 10,
      usage: '/gm discover',
      descriptionKey: 'core.help.description.groupDiscover'
    }
  }, async ({ transport, t }) => {
    const discovered = await groups.discover(transport);
    return {
      handled: true,
      text: discovered.length > 0 ? discovered.map((group) => `${group.displayName} (${group.chatId})`).join('\n') : t('core.group.noDiscovered')
    };
  });

  router.register('gm', 'add-group', {
    ...admin,
    interaction: 'group_same_chat',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 20,
      usage: '/gm add-group',
      descriptionKey: 'core.help.description.groupAdd'
    }
  }, async ({ message, transport, t }) => {
    if (message.context !== 'group') {
      return { handled: true, text: t('core.group.addFromGroup') };
    }
    const scopeId = await groups.addCurrentGroup(message.senderWid, message.chatId, message.chatId);
    await groups.syncCurrentGroupMembers(message.chatId, transport);
    return { handled: true, text: t('core.group.enrolled', { scopeId }) };
  });

  router.register('gm', 'new-scope', {
    ...admin,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 30,
      usage: '/gm new-scope KIND Name',
      descriptionKey: 'core.help.description.groupNewScope'
    }
  }, async ({ message, command, t }) => {
    const kind = command.args[0] as ScopeKind | undefined;
    const name = command.args.slice(1).join(' ');
    if (!kind || !Object.values(ScopeKind).includes(kind) || !name) {
      return { handled: true, text: t('core.group.usageNewScope', { kinds: Object.values(ScopeKind).join('|') }) };
    }
    const scopeId = await groups.newScope(message.senderWid, kind, name);
    return { handled: true, text: t('core.group.scopeCreated', { scopeId }) };
  });

  router.register('gm', 'attach', {
    ...admin,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 40,
      usage: '/gm attach scopeId [chatId]',
      descriptionKey: 'core.help.description.groupAttach'
    }
  }, async ({ command, message, scopeId, t }) => {
    const targetScopeId = command.args[0] ?? scopeId;
    const chatId = command.args[1] ?? message.chatId;
    if (!targetScopeId) {
      return { handled: true, text: t('core.group.usageAttach') };
    }
    await groups.attach(targetScopeId, chatId);
    return { handled: true, text: t('core.group.attached', { chatId, scopeId: targetScopeId }) };
  });

  router.register('gm', 'detach', {
    ...admin,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 50,
      usage: '/gm detach scopeId [chatId]',
      descriptionKey: 'core.help.description.groupDetach'
    }
  }, async ({ command, message, scopeId, t }) => {
    const targetScopeId = command.args[0] ?? scopeId;
    const chatId = command.args[1] ?? message.chatId;
    if (!targetScopeId) {
      return { handled: true, text: t('core.group.usageDetach') };
    }
    const count = await groups.detach(targetScopeId, chatId);
    return { handled: true, text: t('core.group.detached', { count }) };
  });

  router.register('gm', 'mode', {
    ...admin,
    interaction: 'group_same_chat',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 60,
      usage: '/gm mode MODE',
      descriptionKey: 'core.help.description.groupMode'
    }
  }, async ({ command, message, t }) => {
    const mode = command.args[0] as ManagementMode | undefined;
    if (!mode || !Object.values(ManagementMode).includes(mode)) {
      return { handled: true, text: t('core.group.usageMode', { modes: Object.values(ManagementMode).join('|') }) };
    }
    await groups.setMode(message.chatId, mode);
    return { handled: true, text: t('core.group.modeSet', { mode }) };
  });

  router.register('gm', 'health', {
    ...admin,
    interaction: 'group_same_chat',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 70,
      usage: '/gm health',
      descriptionKey: 'core.help.description.groupHealth'
    }
  }, async ({ message, transport }) => ({
    handled: true,
    text: await groups.health(message.chatId, transport)
  }));

  router.register('gm', 'leave', {
    ...admin,
    interaction: 'group_same_chat',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 80,
      usage: '/gm leave',
      descriptionKey: 'core.help.description.groupLeave'
    }
  }, async ({ message, t }) => {
    await groups.markLeft(message.chatId);
    return { handled: true, text: t('core.group.markedLeft') };
  });
}
