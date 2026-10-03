import { describe, expect, it, vi } from 'vitest';
import { resolveCommandMetadata, type CommandMetadata } from '../src/adminBot/router/commandMetadata';
import type { RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { buildScopeNewcomerGuideMessages } from '../src/adminBot/router/scopeGuide';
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

const messages: Record<string, string> = {
  'family.access': 'Access',
  'family.owner': 'Owner',
  'family.reader': 'Reader',
  'family.disabled': 'Disabled',
  'description.whoami': 'Identify yourself.',
  'description.owner': 'Start owner onboarding.',
  'description.read': 'Read scoped data.',
  'description.admin': 'Configure scoped data.',
  'description.disabled': 'Use disabled plugin.',
  'core.help.noneAvailable': 'No commands are available.',
  'core.help.dangerousSuffix': ' [dangerous]'
};

const t: TranslateFn = (key) => messages[key] ?? key;

describe('scope newcomer guide', () => {
  it('builds member-safe scoped command help', async () => {
    const explainPermission = vi.fn(async (input: { action: string }) => ({
      allowed: input.action === 'reader.use',
      reasons: []
    }));

    const guide = await buildScopeNewcomerGuideMessages({
      commands: [
        command('whoami', '*', {
          plane: 'system',
          interaction: 'either_same_chat',
          mutation: 'none',
          help: {
            familyKey: 'family.access',
            familyOrder: 10,
            order: 10,
            usage: '/whoami',
            descriptionKey: 'description.whoami',
            knownTypes: ['bot_group']
          }
        }, 0),
        command('om', 'new-owner', {
          plane: 'system',
          interaction: 'private_same_chat',
          mutation: 'durable',
          help: {
            familyKey: 'family.owner',
            familyOrder: 20,
            order: 10,
            usage: '/om new-owner',
            descriptionKey: 'description.owner',
            knownTypes: ['bot_group']
          }
        }, 1),
        command('reader', 'show', {
          plane: 'group_operation',
          pluginId: 'official.reader',
          permission: 'reader.use',
          mutation: 'none',
          help: {
            familyKey: 'family.reader',
            familyOrder: 30,
            order: 10,
            usage: '/reader show',
            descriptionKey: 'description.read'
          }
        }, 2),
        command('reader', 'config', {
          plane: 'group_operation',
          pluginId: 'official.reader',
          permission: 'plugin.configure',
          mutation: 'durable',
          help: {
            familyKey: 'family.reader',
            familyOrder: 30,
            order: 20,
            usage: '/reader config',
            descriptionKey: 'description.admin'
          }
        }, 3),
        command('disabled', 'show', {
          plane: 'group_operation',
          pluginId: 'official.disabled',
          permission: 'reader.use',
          mutation: 'none',
          help: {
            familyKey: 'family.disabled',
            familyOrder: 40,
            order: 10,
            usage: '/disabled show',
            descriptionKey: 'description.disabled'
          }
        }, 4)
      ],
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actorIdentityId: 'identity-new',
      t,
      catalog: {
        listManifests: () => [],
        enabledFor: async (pluginId) => pluginId !== 'official.disabled',
        configFor: async () => ({})
      },
      explainPermission
    });

    expect(guide).toEqual([
      'Access\n1. /whoami - Identify yourself.',
      'Reader\n2. /reader show - Read scoped data.'
    ]);
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-new',
      action: 'reader.use',
      scopeId: 'scope-1',
      pluginId: 'official.reader',
      groupId: 'group-1',
      groupWid: 'group@g.us'
    }));
  });

  it('returns no messages when no commands are usable', async () => {
    const guide = await buildScopeNewcomerGuideMessages({
      commands: [
        command('reader', 'config', {
          plane: 'group_operation',
          pluginId: 'official.reader',
          permission: 'plugin.configure',
          mutation: 'durable',
          help: {
            familyKey: 'family.reader',
            usage: '/reader config',
            descriptionKey: 'description.admin'
          }
        }, 0)
      ],
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      actorIdentityId: 'identity-new',
      t,
      catalog: {
        listManifests: () => [],
        enabledFor: async () => true,
        configFor: async () => ({})
      },
      explainPermission: async () => ({ allowed: false, reasons: [] })
    });

    expect(guide).toEqual([]);
  });

  it('limits newcomer guide entries to selected commands and families', async () => {
    const guide = await buildScopeNewcomerGuideMessages({
      commands: [
        command('reader', 'show', {
          plane: 'group_operation',
          pluginId: 'official.reader',
          permission: 'reader.use',
          mutation: 'none',
          help: {
            familyKey: 'family.reader',
            familyOrder: 20,
            usage: '/reader show',
            descriptionKey: 'description.read'
          }
        }, 0),
        command('reader', 'config', {
          plane: 'group_operation',
          pluginId: 'official.reader',
          permission: 'reader.use',
          mutation: 'none',
          help: {
            familyKey: 'family.reader',
            familyOrder: 20,
            usage: '/reader config',
            descriptionKey: 'description.admin'
          }
        }, 1),
        command('whoami', '*', {
          plane: 'system',
          mutation: 'none',
          help: {
            familyKey: 'family.access',
            familyOrder: 10,
            usage: '/whoami',
            descriptionKey: 'description.whoami',
            knownTypes: ['bot_group']
          }
        }, 2)
      ],
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      actorIdentityId: 'identity-new',
      t,
      catalog: {
        listManifests: () => [],
        enabledFor: async () => true,
        configFor: async () => ({})
      },
      explainPermission: async () => ({ allowed: true, reasons: [] }),
      exposure: {
        exposureMode: 'selected',
        includeCommands: ['reader show'],
        includeFamilies: ['family.access']
      }
    });

    expect(guide).toEqual([
      'Access\n1. /whoami - Identify yourself.',
      'Reader\n2. /reader show - Read scoped data.'
    ]);
  });

  it('removes excluded newcomer guide commands and families', async () => {
    const guide = await buildScopeNewcomerGuideMessages({
      commands: [
        command('reader', 'show', {
          plane: 'group_operation',
          pluginId: 'official.reader',
          permission: 'reader.use',
          mutation: 'none',
          help: {
            familyKey: 'family.reader',
            familyOrder: 20,
            usage: '/reader show',
            descriptionKey: 'description.read'
          }
        }, 0),
        command('reader', 'config', {
          plane: 'group_operation',
          pluginId: 'official.reader',
          permission: 'reader.use',
          mutation: 'none',
          help: {
            familyKey: 'family.reader',
            familyOrder: 20,
            usage: '/reader config',
            descriptionKey: 'description.admin'
          }
        }, 1),
        command('whoami', '*', {
          plane: 'system',
          mutation: 'none',
          help: {
            familyKey: 'family.access',
            familyOrder: 10,
            usage: '/whoami',
            descriptionKey: 'description.whoami',
            knownTypes: ['bot_group']
          }
        }, 2)
      ],
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      actorIdentityId: 'identity-new',
      t,
      catalog: {
        listManifests: () => [],
        enabledFor: async () => true,
        configFor: async () => ({})
      },
      explainPermission: async () => ({ allowed: true, reasons: [] }),
      exposure: {
        exposureMode: 'all-except',
        excludeCommands: ['/reader config'],
        excludeFamilies: ['family.access']
      }
    });

    expect(guide).toEqual([
      'Reader\n1. /reader show - Read scoped data.'
    ]);
  });

  it('hides dangerous newcomer guide commands unless explicitly allowed', async () => {
    const input = {
      commands: [
        command('reader', 'delete', {
          plane: 'group_operation',
          pluginId: 'official.reader',
          permission: 'reader.use',
          mutation: 'durable',
          dangerous: true,
          help: {
            familyKey: 'family.reader',
            usage: '/reader delete',
            descriptionKey: 'description.admin'
          }
        }, 0)
      ],
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      actorIdentityId: 'identity-new',
      t,
      catalog: {
        listManifests: () => [],
        enabledFor: async () => true,
        configFor: async () => ({})
      },
      explainPermission: async () => ({ allowed: true, reasons: [] })
    };

    await expect(buildScopeNewcomerGuideMessages(input)).resolves.toEqual([]);
    await expect(buildScopeNewcomerGuideMessages({
      ...input,
      exposure: { includeDangerous: true }
    })).resolves.toEqual([
      'Reader\n1. /reader delete - Configure scoped data. [dangerous]'
    ]);
  });
});
