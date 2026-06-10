import type { CommandRouter } from '../../router/commandRouter';
import type { KnownAccountType } from '../../authz/knownAccounts';
import type { CommandResponse } from '../../router/responseDispatcher';
import { UserLabelService } from '../../identity/userLabel';
import {
  AccessManager,
  ACCESS_PLANES,
  KNOWN_TYPES,
  normalizeAccessPlane,
  normalizeKnownType
} from './accessManager';

export function registerAccessCommands(router: CommandRouter, accessManager: AccessManager): void {
  const userLabels = new UserLabelService();
  const selfKnownTypes: KnownAccountType[] = ['bot_admin', 'bot_group'];
  const selfHelp = {
    family: 'Access',
    familyOrder: 45,
    knownTypes: selfKnownTypes
  };

  router.register('whoami', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    featureId: 'access.core',
    help: {
      ...selfHelp,
      order: 10,
      usage: '/whoami',
      description: 'Show your WhatsApp ID and current access classification.'
    }
  }, async ({ message, transport, scopeId }) => {
    const text = await accessManager.formatProfile({
      wid: message.senderWid,
      transport,
      ...(scopeId ? { scopeId } : {})
    });
    return selfResponse(text);
  });

  router.register('am', 'me', {
    plane: 'system',
    interaction: 'either_same_chat',
    featureId: 'access.core',
    help: {
      ...selfHelp,
      order: 20,
      usage: '/am me',
      description: 'Show your known type, access planes, and contact state.'
    }
  }, async ({ message, transport, scopeId }) => {
    const text = await accessManager.formatProfile({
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
    featureId: 'access.core',
    permission: 'permission.inspect',
    auditAction: 'access.admin'
  };

  router.register('am', 'inspect', {
    ...botAdmin,
    help: {
      family: 'Access',
      familyOrder: 45,
      order: 30,
      usage: '/am inspect @user|wid',
      description: 'Inspect an account known type and access planes.'
    }
  }, async ({ command, transport, scopeId }) => {
    const targetWid = targetFrom(command.mentions, command.args);
    if (!targetWid) {
      return { handled: true, text: 'Usage: /am inspect @user|wid' };
    }
    return {
      handled: true,
      text: await accessManager.formatProfile({
        wid: targetWid,
        transport,
        ...(scopeId ? { scopeId } : {})
      })
    };
  });

  router.register('am', 'sources', {
    ...botAdmin,
    help: {
      family: 'Access',
      familyOrder: 45,
      order: 40,
      usage: '/am sources @user|wid',
      description: 'Show access provenance for an account.'
    }
  }, async ({ command, transport }) => {
    const targetWid = targetFrom(command.mentions, command.args);
    if (!targetWid) {
      return { handled: true, text: 'Usage: /am sources @user|wid' };
    }
    const rows = await accessManager.sourceLines(targetWid);
    const targetLabel = await userLabels.label({ wid: targetWid, transport });
    return {
      handled: true,
      text: rows.length > 0 ? rows.join('\n') : `No access sources found for ${targetLabel}.`
    };
  });

  router.register('am', 'explain', {
    ...botAdmin,
    help: {
      family: 'Access',
      familyOrder: 45,
      order: 50,
      usage: '/am explain @user|wid [scopeId]',
      description: 'Explain an account access classification.'
    }
  }, async ({ command, transport, scopeId }) => {
    const targetWid = targetFrom(command.mentions, command.args);
    if (!targetWid) {
      return { handled: true, text: 'Usage: /am explain @user|wid [scopeId]' };
    }
    const explicitScopeId = command.args.find((arg) => arg !== targetWid && !arg.includes('@'));
    return {
      handled: true,
      text: await accessManager.explain({
        wid: targetWid,
        transport,
        scopeId: explicitScopeId ?? scopeId
      })
    };
  });

  router.register('am', 'list', {
    ...botAdmin,
    help: {
      family: 'Access',
      familyOrder: 45,
      order: 60,
      usage: '/am list known-type|access-plane VALUE [scopeId]',
      description: 'List accounts by known type or access plane.'
    }
  }, async ({ command, transport }) => {
    const mode = command.args[0]?.toLowerCase();
    if (mode === 'known-type') {
      const knownType = normalizeKnownType(command.args[1]);
      if (!knownType) {
        return { handled: true, text: `Usage: /am list known-type ${KNOWN_TYPES.join('|')}` };
      }
      const rows = await accessManager.listKnownType(knownType, transport);
      return { handled: true, text: rows.length > 0 ? rows.join('\n') : `No accounts classified as ${knownType}.` };
    }

    if (mode === 'access-plane') {
      const accessPlane = normalizeAccessPlane(command.args[1]);
      if (!accessPlane) {
        return { handled: true, text: `Usage: /am list access-plane ${ACCESS_PLANES.join('|')} [scopeId]` };
      }
      const rows = await accessManager.listAccessPlane(accessPlane, command.args[2]);
      return { handled: true, text: rows.length > 0 ? rows.join('\n') : `No accounts currently have ${accessPlane}.` };
    }

    return { handled: true, text: 'Usage: /am list known-type|access-plane VALUE [scopeId]' };
  });

  router.register('am', 'refresh', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_admin',
    requiresManagedGroup: true,
    featureId: 'access.core',
    auditAction: 'access.refresh',
    help: {
      family: 'Access',
      familyOrder: 45,
      order: 70,
      usage: '/am refresh group',
      description: 'Refresh known group-member and group-admin state.'
    }
  }, async ({ command, message, transport }) => {
    const target = command.args[0]?.toLowerCase();
    if (target !== 'group') {
      return { handled: true, text: 'Usage: /am refresh group' };
    }
    const count = await accessManager.refreshGroup(message.chatId, transport);
    return { handled: true, text: `Synced ${count} group participant(s).` };
  });

  router.register('am', 'refresh-contacts', {
    ...botAdmin,
    help: {
      family: 'Access',
      familyOrder: 45,
      order: 80,
      usage: '/am refresh-contacts',
      description: 'Check the live bot contact list size.'
    }
  }, async ({ transport }) => {
    const count = await accessManager.refreshContacts(transport);
    return { handled: true, text: `Observed ${count} bot contact(s). Contact known-type is checked live.` };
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
