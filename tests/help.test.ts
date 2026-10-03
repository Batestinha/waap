import { describe, expect, it } from 'vitest';
import type { AccessPlane } from '../src/platform/governance/authz/accessPlanes';
import type { KnownAccountType } from '../src/platform/governance/authz/knownAccounts';
import { resolveCommandMetadata, type CommandMetadata, type CommandPrincipal } from '../src/adminBot/router/commandMetadata';
import type { RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { buildHelpMessages } from '../src/adminBot/router/help';
import type { TranslateFn } from '../src/platform/i18n';

function command(
  namespace: string,
  subcommand: string,
  metadata: CommandMetadata,
  registrationOrder: number
): RegisteredCommand {
  return {
    namespace,
    subcommand,
    metadata: resolveCommandMetadata(metadata),
    registrationOrder
  };
}

const commands = [
  command('help', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      familyKey: 'test.family.system',
      descriptionKey: 'test.description.help',
      hidden: true
    }
  }, 0),
  command('om', 'new-owner', {
    plane: 'system',
    interaction: 'private_same_chat',
    mutation: 'durable',
    help: {
      familyKey: 'test.family.ownerOnboarding',
      familyOrder: 10,
      order: 10,
      usage: '/om new-owner',
      descriptionKey: 'test.description.ownerNewOwner',
      knownTypes: ['bot_admin', 'bot_group', 'bot_contact']
    }
  }, 1),
  command('om', 'list', {
    plane: 'bot_admin',
    requiredAccessPlane: 'bot_admin',
    requiredPrincipal: 'bound_owner',
    mutation: 'none',
    help: {
      familyKey: 'test.family.ownerManagement',
      familyOrder: 20,
      order: 10,
      usage: '/om list',
      descriptionKey: 'test.description.ownerList'
    }
  }, 2),
  command('whoami', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      familyKey: 'test.family.access',
      familyOrder: 45,
      order: 10,
      usage: '/whoami',
      descriptionKey: 'test.description.whoami',
      knownTypes: ['bot_admin', 'bot_group']
    }
  }, 3),
  command('am', 'me', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      familyKey: 'test.family.access',
      familyOrder: 45,
      order: 20,
      usage: '/am me',
      descriptionKey: 'test.description.accessMe',
      knownTypes: ['bot_admin', 'bot_group']
    }
  }, 4),
  command('gm', 'health', {
    plane: 'group_operation',
    requiredAccessPlane: 'group_member',
    mutation: 'cache',
    help: {
      familyKey: 'test.family.groups',
      familyOrder: 80,
      order: 10,
      usage: '/gm health',
      descriptionKey: 'test.description.groupHealth'
    }
  }, 5),
  command('gm', 'leave', {
    plane: 'group_operation',
    requiredAccessPlane: 'group_admin',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'test.family.groups',
      familyOrder: 80,
      order: 20,
      usage: '/gm leave',
      descriptionKey: 'test.description.groupLeave'
    }
  }, 6)
];

const messages: Record<string, string> = {
  'test.family.system': 'System',
  'test.family.ownerOnboarding': 'Owner onboarding',
  'test.family.ownerManagement': 'Owner management',
  'test.family.access': 'Access',
  'test.family.groups': 'Groups',
  'test.description.help': 'Show help.',
  'test.description.ownerNewOwner': 'Ask the owner to approve new subowner access.',
  'test.description.ownerList': 'List owner state.',
  'test.description.whoami': 'Show your WhatsApp ID and current access classification.',
  'test.description.accessMe': 'Show your known type, access planes, and contact state.',
  'test.description.groupHealth': 'Show group health.',
  'test.description.groupLeave': 'Leave the managed group.',
  'core.help.noneAvailable': 'Help\nNo commands are available for your current access plane.',
  'core.help.dangerousSuffix': ' [dangerous]'
};

const t: TranslateFn = (key) => messages[key] ?? key;

function helpFor(
  knownType: KnownAccountType,
  accessPlanes: AccessPlane[],
  principals: CommandPrincipal[] = []
): string[] {
  return buildHelpMessages(commands, { knownType, accessPlanes, principals }, t);
}

describe('help renderer', () => {
  it('shows only owner onboarding to bot-contact accounts', () => {
    expect(helpFor('bot_contact', [])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve new subowner access.'
    ]);
  });

  it('numbers entries across family messages for group members', () => {
    expect(helpFor('bot_group', ['group_member'])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve new subowner access.',
      'Access\n2. /whoami - Show your WhatsApp ID and current access classification.\n3. /am me - Show your known type, access planes, and contact state.',
      'Groups\n4. /gm health - Show group health.'
    ]);
  });

  it('includes group-admin commands when the caller has that access plane', () => {
    expect(helpFor('bot_group', ['group_admin'])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve new subowner access.',
      'Access\n2. /whoami - Show your WhatsApp ID and current access classification.\n3. /am me - Show your known type, access planes, and contact state.',
      'Groups\n4. /gm health - Show group health.\n5. /gm leave - Leave the managed group. [dangerous]'
    ]);
  });

  it('hides principal-specific bot-admin commands from generic bot admins', () => {
    expect(helpFor('bot_admin', ['bot_admin'])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve new subowner access.',
      'Access\n2. /whoami - Show your WhatsApp ID and current access classification.\n3. /am me - Show your known type, access planes, and contact state.'
    ]);
  });

  it('includes principal-specific bot-admin command families for bound owners', () => {
    expect(helpFor('bot_admin', ['bot_admin'], ['bound_owner'])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve new subowner access.',
      'Owner management\n2. /om list - List owner state.',
      'Access\n3. /whoami - Show your WhatsApp ID and current access classification.\n4. /am me - Show your known type, access planes, and contact state.'
    ]);
  });
});
