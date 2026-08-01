import { describe, expect, it, vi } from 'vitest';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';
import type { TranslateFn } from '../src/platform/i18n';
import { resolveCommandMetadata, type CommandMetadata } from '../src/adminBot/router/commandMetadata';
import type { RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { buildHelpCatalog } from '../src/adminBot/router/helpCatalog';
import { filterAvailableHelpCommands } from '../src/adminBot/router/helpAvailability';
import { parseHelpQuery, resolveHelpQuery } from '../src/adminBot/router/helpQuery';
import { HELP_PAGE_SIZE, renderHelpSelection } from '../src/adminBot/router/helpRenderer';
import type { GroupCapabilities } from '../src/platform/transport/transportTypes';

const messages: Record<string, string> = {
  'feature.title': 'Do As',
  'feature.summary': 'Audited group administration.',
  'topic.members.title': 'Members',
  'topic.members.summary': 'Manage group members.',
  'topic.members.instructions': 'Mention the exact person and confirm the change.',
  'topic.messages.title': 'Messages',
  'topic.messages.summary': 'Manage messages.',
  'leaf.remove.title': 'Remove a member',
  'leaf.remove.description': 'Remove one person from the selected group.',
  'leaf.remove.example': '/doas remove @person --confirm',
  'leaf.send.description': 'Send a message.',
  'leaf.send.example': '/doas send Hello --confirm',
  'core.help.noneAvailable': 'No help is available.',
  'core.help.indexTitle': 'Help',
  'core.help.indexIntro': 'Features available here:',
  'core.help.fallbackTopicTitle': 'Commands',
  'core.help.fallbackTopicSummary': 'Available commands.',
  'core.help.matchesTitle': 'Matches for {query}',
  'core.help.usageLabel': 'Usage',
  'core.help.instructionsLabel': 'Requirements',
  'core.help.examplesLabel': 'Examples',
  'core.help.dangerousLabel': 'dangerous',
  'core.help.confirmationLabel': 'confirmation required',
  'core.help.pageLabel': 'Page {page}/{pages}.',
  'core.help.nextPageRoot': 'Next: /help --page {page}',
  'core.help.nextPagePath': 'Next: /help {path} --page {page}'
};

const t: TranslateFn = (key, params) => Object.entries(params ?? {}).reduce(
  (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
  messages[key] ?? key
);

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

function doasCommands(): RegisteredCommand[] {
  return [
    command('doas', 'remove', {
      plane: 'group_operation',
      interaction: 'either_same_chat',
      pluginId: 'official.doas',
      permission: 'doas.membership',
      mutation: 'durable',
      dangerous: true,
      assistant: { requiresConfirmation: true },
      help: {
        familyKey: 'feature.title',
        featureId: 'doas',
        topicId: 'members',
        titleKey: 'leaf.remove.title',
        usage: '/doas remove @person [reason] [--confirm]',
        descriptionKey: 'leaf.remove.description',
        exampleKeys: ['leaf.remove.example'],
        aliases: ['kick'],
        keywords: ['remove', 'person', 'member']
      }
    }, 0),
    command('doas', 'send', {
      plane: 'group_operation',
      interaction: 'either_same_chat',
      pluginId: 'official.doas',
      permission: 'doas.message',
      mutation: 'durable',
      dangerous: true,
      assistant: { requiresConfirmation: true },
      help: {
        familyKey: 'feature.title',
        featureId: 'doas',
        topicId: 'messages',
        usage: '/doas send <text> [--confirm]',
        descriptionKey: 'leaf.send.description',
        exampleKeys: ['leaf.send.example'],
        keywords: ['send', 'message']
      }
    }, 1)
  ];
}

function doasManifest(): PluginManifest {
  return {
    pluginId: 'official.doas',
    commands: ['/doas remove', '/doas send'],
    help: {
      featureId: 'doas',
      titleKey: 'feature.title',
      summaryKey: 'feature.summary',
      aliases: ['do as'],
      topics: [
        {
          topicId: 'messages',
          titleKey: 'topic.messages.title',
          summaryKey: 'topic.messages.summary',
          commands: ['/doas send'],
          keywords: ['send']
        },
        {
          topicId: 'members',
          titleKey: 'topic.members.title',
          summaryKey: 'topic.members.summary',
          commands: ['/doas remove'],
          instructionKeys: ['topic.members.instructions'],
          keywords: ['member', 'remove', 'kick']
        }
      ]
    }
  } as unknown as PluginManifest;
}

function availability(overrides: Record<string, unknown> = {}) {
  const enabledFor = vi.fn(async () => true);
  const configFor = vi.fn(async () => ({}));
  return {
    surface: 'group' as const,
    knownType: 'bot_group' as const,
    accessPlanes: ['group_admin' as const],
    actorWids: ['member@c.us'],
    scopeId: 'scope-child',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    catalog: {
      listManifests: () => [doasManifest()],
      enabledFor,
      configFor
    },
    explainPermission: async () => ({ allowed: true, reasons: [] }),
    hasCurrentManagedGroupMembership: async () => true,
    ...overrides
  };
}

function capabilities(overrides: Partial<GroupCapabilities> = {}): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true,
    ...overrides
  };
}

describe('hierarchical help catalog', () => {
  it('renders feature categories and exact leaf help without dumping sibling actions', async () => {
    const catalog = await buildHelpCatalog({
      commands: doasCommands(),
      manifests: [doasManifest()],
      t,
      availability: availability()
    });

    const root = renderHelpSelection(catalog, resolveHelpQuery(catalog, ''), t);
    expect(root).toContain('Do As');
    expect(root).toContain('/help doas');
    expect(root).not.toContain('/doas remove @person');

    const feature = renderHelpSelection(catalog, resolveHelpQuery(catalog, 'doas'), t);
    expect(feature).toContain('Messages');
    expect(feature).toContain('Members');
    expect(feature).not.toContain('/doas remove @person');

    const topic = renderHelpSelection(catalog, resolveHelpQuery(catalog, 'doas members'), t);
    expect(topic).toContain('/doas remove @person [reason] [--confirm]');
    expect(topic).not.toContain('/doas send <text>');

    const leaf = renderHelpSelection(catalog, resolveHelpQuery(catalog, '/doas remove'), t);
    expect(leaf).toContain('Usage: /doas remove @person [reason] [--confirm]');
    expect(leaf).toContain('Mention the exact person and confirm the change.');
    expect(leaf).toContain('/doas remove @person --confirm');
    expect(leaf).toContain('dangerous · confirmation required');
    expect(leaf).not.toContain('/doas send <text>');
    expect(leaf).not.toMatch(/lock\|unlock\|delete/);
  });

  it('parses page flags and paginates only between root entries', async () => {
    const commands = Array.from({ length: HELP_PAGE_SIZE + 1 }, (_, index) => command(`feature${index}`, '*', {
      plane: 'system',
      interaction: 'either_same_chat',
      mutation: 'none',
      help: {
        familyKey: `family.${index}`,
        familyOrder: index,
        usage: `/feature${index}`,
        descriptionKey: `description.${index}`
      }
    }, index));
    const localT: TranslateFn = (key, params) => {
      if (key.startsWith('family.')) return `Feature ${key.slice('family.'.length)}`;
      if (key.startsWith('description.')) return `Summary ${key.slice('description.'.length)}`;
      return t(key, params);
    };
    const catalog = await buildHelpCatalog({
      commands,
      t: localT,
      availability: {
        surface: 'group',
        knownType: 'bot_group',
        accessPlanes: ['group_member'],
        actorWids: ['member@c.us']
      }
    });

    expect(parseHelpQuery('/help --page 2')).toEqual({ query: '', page: 2 });
    const first = renderHelpSelection(catalog, resolveHelpQuery(catalog, ''), localT);
    const second = renderHelpSelection(catalog, resolveHelpQuery(catalog, '--page=2'), localT);
    expect(first).toContain('Feature 7');
    expect(first).not.toContain('Feature 8');
    expect(first).toContain('Next: /help --page 2');
    expect(second).toContain('Feature 8');
    expect(second).not.toContain('Feature 7');
  });

  it('ranks natural-language matches and falls back to the root when none match', async () => {
    const catalog = await buildHelpCatalog({
      commands: doasCommands(),
      manifests: [doasManifest()],
      t,
      availability: availability()
    });
    const match = resolveHelpQuery(catalog, 'how do I remove someone?');
    expect(match.kind).toBe('matches');
    if (match.kind === 'matches') {
      expect(match.matches[0]?.kind).toBe('leaf');
      expect(match.matches[0]?.kind === 'leaf' && match.matches[0].leaf.route).toBe('/doas remove');
    }
    expect(resolveHelpQuery(catalog, 'quantum banana').kind).toBe('root');
  });
});

describe('help availability', () => {
  it('uses effective enablement, member config, permission, membership, and bot capabilities', async () => {
    const commands = doasCommands();
    commands[0]!.metadata.allowCurrentManagedGroupMemberConfigPath = 'member.enabled';
    commands[0]!.metadata.requiredBotCapabilities = ['canRemoveMembers'];
    const enabledFor = vi.fn(async (_pluginId: string, scopeId: string) => scopeId === 'scope-child');
    const explainPermission = vi.fn(async (input: { allowCurrentManagedGroupMember?: boolean }) => ({
      allowed: input.allowCurrentManagedGroupMember === true,
      reasons: []
    }));
    const context = availability({
      catalog: {
        listManifests: () => [doasManifest()],
        enabledFor,
        configFor: async () => ({ member: { enabled: true } })
      },
      accessPlanes: ['group_member'],
      explainPermission,
      botCapabilities: capabilities()
    });

    const visible = await filterAvailableHelpCommands(commands, context);
    expect(visible.map((item) => item.subcommand)).toEqual(['remove']);
    expect(enabledFor).toHaveBeenCalledWith('official.doas', 'scope-child');
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      allowCurrentManagedGroupMember: true
    }));

    await expect(filterAvailableHelpCommands(commands, {
      ...context,
      hasCurrentManagedGroupMembership: async () => false
    })).resolves.toEqual([]);
    await expect(filterAvailableHelpCommands(commands, {
      ...context,
      botCapabilities: capabilities({ canRemoveMembers: false })
    })).resolves.toEqual([]);
  });
});
