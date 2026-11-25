import type { CommandRouter } from '../router/commandRouter';
import type { KnownAccountType } from '../../platform/governance/authz/knownAccounts';
import type { CommandResponse } from '../router/responseDispatcher';
import { UserLabelService } from '../../platform/identity/userLabel';
import {
  AccountManager,
  ACCESS_INVENTORY_HEADER,
  ACCESS_PLANES,
  KNOWN_TYPES,
  normalizeAccessPlane,
  normalizeKnownType
} from '../../platform/governance/accounts/accountManager';

export function registerAccountCommands(router: CommandRouter, accountManager: AccountManager): void {
  const userLabels = new UserLabelService();
  const selfKnownTypes: KnownAccountType[] = ['bot_admin', 'bot_group'];
  const selfHelp = {
    familyKey: 'core.help.family.access',
    familyOrder: 45,
    knownTypes: selfKnownTypes
  };

  router.register('whoami', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      ...selfHelp,
      order: 10,
      usage: '/whoami',
      descriptionKey: 'core.help.description.whoami'
    }
  }, async ({ message, transport, scopeId }) => {
    const text = await accountManager.formatProfile({
      wid: message.senderWid,
      transport,
      ...(scopeId ? { scopeId } : {})
    });
    return selfResponse(text);
  });

  router.register('am', 'me', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      ...selfHelp,
      order: 20,
      usage: '/am me',
      descriptionKey: 'core.help.description.accessMe'
    }
  }, async ({ message, transport, scopeId }) => {
    const text = await accountManager.formatProfile({
      wid: message.senderWid,
      transport,
      ...(scopeId ? { scopeId } : {})
    });
    return selfResponse(text);
  });

  const botAdmin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    permission: 'permission.inspect',
    auditAction: 'access.admin',
    mutation: 'none' as const
  };

  router.register('am', 'inspect', {
    ...botAdmin,
    help: {
      familyKey: 'core.help.family.access',
      familyOrder: 45,
      order: 30,
      usage: '/am inspect @user|wid',
      descriptionKey: 'core.help.description.accessInspect'
    }
  }, async ({ command, transport, scopeId, t }) => {
    const targetWid = targetFrom(command.mentions, command.args);
    if (!targetWid) {
      return { handled: true, text: t('core.access.usageInspect'), messageSlot: { key: 'core.access.usageInspect' } };
    }
    return {
      handled: true,
      text: await accountManager.formatProfile({
        wid: targetWid,
        transport,
        ...(scopeId ? { scopeId } : {})
      })
    };
  });

  router.register('am', 'sources', {
    ...botAdmin,
    help: {
      familyKey: 'core.help.family.access',
      familyOrder: 45,
      order: 40,
      usage: '/am sources @user|wid',
      descriptionKey: 'core.help.description.accessSources'
    }
  }, async ({ command, transport, t }) => {
    const targetWid = targetFrom(command.mentions, command.args);
    if (!targetWid) {
      return { handled: true, text: t('core.access.usageSources'), messageSlot: { key: 'core.access.usageSources' } };
    }
    const rows = await accountManager.sourceLines(targetWid);
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return {
      handled: true,
      text: rows.length > 0 ? rows.join('\n') : t('core.access.noSources', { targetLabel })
    };
  });

  router.register('am', 'explain', {
    ...botAdmin,
    help: {
      familyKey: 'core.help.family.access',
      familyOrder: 45,
      order: 50,
      usage: '/am explain @user|wid [scopeId]',
      descriptionKey: 'core.help.description.accessExplain'
    }
  }, async ({ command, transport, scopeId, t }) => {
    const targetWid = targetFrom(command.mentions, command.args);
    if (!targetWid) {
      return { handled: true, text: t('core.access.usageExplain'), messageSlot: { key: 'core.access.usageExplain' } };
    }
    const explicitScopeId = command.args.find((arg) => arg !== targetWid && !arg.includes('@'));
    return {
      handled: true,
      text: await accountManager.explain({
        wid: targetWid,
        transport,
        scopeId: explicitScopeId ?? scopeId
      })
    };
  });

  router.register('am', 'list', {
    ...botAdmin,
    help: {
      familyKey: 'core.help.family.access',
      familyOrder: 45,
      order: 60,
      usage: '/am list [known-type|access-plane VALUE [scopeId]]',
      descriptionKey: 'core.help.description.accessList'
    }
  }, async ({ command, transport, t }) => {
    const mode = command.args[0]?.toLowerCase();
    if (!mode) {
      const rows = await accountManager.listKnownAccounts(transport);
      return { handled: true, text: [ACCESS_INVENTORY_HEADER, ...rows].join('\n') };
    }

    if (mode === 'known-type') {
      const knownType = normalizeKnownType(command.args[1]);
      if (!knownType) {
        return { handled: true, text: t('core.access.usageListKnownType', { knownTypes: KNOWN_TYPES.join('|') }), messageSlot: { key: 'core.access.usageListKnownType' } };
      }
      const rows = await accountManager.listKnownType(knownType, transport);
      return { handled: true, text: rows.length > 0 ? rows.join('\n') : t('core.access.noKnownType', { knownType }) };
    }

    if (mode === 'access-plane') {
      const accessPlane = normalizeAccessPlane(command.args[1]);
      if (!accessPlane) {
        return { handled: true, text: t('core.access.usageListAccessPlane', { accessPlanes: ACCESS_PLANES.join('|') }), messageSlot: { key: 'core.access.usageListAccessPlane' } };
      }
      const rows = await accountManager.listAccessPlane(accessPlane, command.args[2]);
      return { handled: true, text: rows.length > 0 ? rows.join('\n') : t('core.access.noAccessPlane', { accessPlane }) };
    }

    return { handled: true, text: t('core.access.usageList'), messageSlot: { key: 'core.access.usageList' } };
  });

  router.register('am', 'refresh', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_admin',
    requiresManagedGroup: true,
    auditAction: 'access.refresh',
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.access',
      familyOrder: 45,
      order: 70,
      usage: '/am refresh group',
      descriptionKey: 'core.help.description.accessRefresh'
    }
  }, async ({ command, message, transport, t }) => {
    const target = command.args[0]?.toLowerCase();
    if (target !== 'group') {
      return { handled: true, text: t('core.access.usageRefresh'), messageSlot: { key: 'core.access.usageRefresh' } };
    }
    const count = await accountManager.refreshGroup(message.chatId, transport);
    return { handled: true, text: t('core.access.syncedGroupParticipants', { count }), messageSlot: { key: 'core.access.syncedGroupParticipants' } };
  });

  router.register('am', 'refresh-contacts', {
    ...botAdmin,
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.access',
      familyOrder: 45,
      order: 80,
      usage: '/am refresh-contacts',
      descriptionKey: 'core.help.description.accessRefreshContacts'
    }
  }, async ({ transport, t }) => {
    const count = await accountManager.refreshContacts(transport);
    return { handled: true, text: t('core.access.observedContacts', { count }), messageSlot: { key: 'core.access.observedContacts' } };
  });
}

function targetFrom(mentions: string[], args: string[]): string | undefined {
  return mentions[0] ?? args.find((arg) => arg.includes('@'));
}

function selfResponse(text: string): { handled: true; response: CommandResponse } {
  const isContactOnly = text.includes('strongestKnownType=bot_contact');
  return {
    handled: true,
    response: isContactOnly ? { kind: 'none' } : { kind: 'text', text }
  };
}
