import { describe, expect, it } from 'vitest';
import type { AccessPlane } from '../src/authz/accessPlanes';
import type { KnownAccountType } from '../src/authz/knownAccounts';
import { resolveCommandMetadata, type CommandMetadata } from '../src/router/commandMetadata';
import type { RegisteredCommand } from '../src/router/commandRouter';
import { buildHelpMessages } from '../src/router/help';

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
    help: {
      family: 'System',
      description: 'Show help.',
      hidden: true
    }
  }, 0),
  command('om', 'new-owner', {
    plane: 'system',
    interaction: 'private_same_chat',
    help: {
      family: 'Owner onboarding',
      familyOrder: 10,
      order: 10,
      usage: '/om new-owner',
      description: 'Ask the owner to approve a new subowner OTP session.',
      knownTypes: ['bot_admin', 'bot_group', 'bot_contact']
    }
  }, 1),
  command('om', 'list', {
    plane: 'bot_admin',
    requiredAccessPlane: 'bot_admin',
    help: {
      family: 'Owner management',
      familyOrder: 20,
      order: 10,
      usage: '/om list',
      description: 'List owner state.'
    }
  }, 2),
  command('whoami', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    help: {
      family: 'Access',
      familyOrder: 45,
      order: 10,
      usage: '/whoami',
      description: 'Show your WhatsApp ID and current access classification.',
      knownTypes: ['bot_admin', 'bot_group']
    }
  }, 3),
  command('am', 'me', {
    plane: 'system',
    interaction: 'either_same_chat',
    help: {
      family: 'Access',
      familyOrder: 45,
      order: 20,
      usage: '/am me',
      description: 'Show your known type, access planes, and contact state.',
      knownTypes: ['bot_admin', 'bot_group']
    }
  }, 4),
  command('poll', 'create', {
    plane: 'group_operation',
    requiredAccessPlane: 'group_member',
    help: {
      family: 'Polls',
      familyOrder: 80,
      order: 10,
      usage: '/poll create Question | A | B',
      description: 'Create a poll.'
    }
  }, 5),
  command('poll', 'close', {
    plane: 'group_operation',
    requiredAccessPlane: 'group_admin',
    dangerous: true,
    help: {
      family: 'Polls',
      familyOrder: 80,
      order: 20,
      usage: '/poll close pollId',
      description: 'Close a poll.'
    }
  }, 6),
  command('tag', 'list', {
    plane: 'group_operation',
    requiredAccessPlane: 'group_member',
    help: {
      family: 'Tags',
      familyOrder: 120,
      order: 10,
      usage: '/tag list',
      description: 'List tags.'
    }
  }, 7)
];

function helpFor(knownType: KnownAccountType, accessPlanes: AccessPlane[]): string[] {
  return buildHelpMessages(commands, { knownType, accessPlanes });
}

describe('help renderer', () => {
  it('shows only owner onboarding to bot-contact accounts', () => {
    expect(helpFor('bot_contact', [])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve a new subowner OTP session.'
    ]);
  });

  it('numbers entries across family messages for group members', () => {
    expect(helpFor('bot_group', ['group_member'])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve a new subowner OTP session.',
      'Access\n2. /whoami - Show your WhatsApp ID and current access classification.\n3. /am me - Show your known type, access planes, and contact state.',
      'Polls\n4. /poll create Question | A | B - Create a poll.',
      'Tags\n5. /tag list - List tags.'
    ]);
  });

  it('includes group-admin commands when the caller has that access plane', () => {
    expect(helpFor('bot_group', ['group_admin'])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve a new subowner OTP session.',
      'Access\n2. /whoami - Show your WhatsApp ID and current access classification.\n3. /am me - Show your known type, access planes, and contact state.',
      'Polls\n4. /poll create Question | A | B - Create a poll.\n5. /poll close pollId - Close a poll. [dangerous]',
      'Tags\n6. /tag list - List tags.'
    ]);
  });

  it('includes bot-admin command families for bot admins', () => {
    expect(helpFor('bot_admin', ['bot_admin'])).toEqual([
      'Owner onboarding\n1. /om new-owner - Ask the owner to approve a new subowner OTP session.',
      'Owner management\n2. /om list - List owner state.',
      'Access\n3. /whoami - Show your WhatsApp ID and current access classification.\n4. /am me - Show your known type, access planes, and contact state.'
    ]);
  });
});
