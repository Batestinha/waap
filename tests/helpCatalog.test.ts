import { describe, expect, it, vi } from 'vitest';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';
import { collectDefaultLanguageCatalogs, type TranslateFn } from '../src/platform/i18n';
import { resolveCommandMetadata, type CommandMetadata } from '../src/adminBot/router/commandMetadata';
import type { RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { buildHelpCatalog } from '../src/adminBot/router/helpCatalog';
import { filterAvailableHelpCommands } from '../src/adminBot/router/helpAvailability';
import { parseHelpQuery, resolveHelpMenu, resolveHelpQuery } from '../src/adminBot/router/helpQuery';
import {
  HELP_PAGE_SIZE,
  helpNavigationPage,
  renderHelpSelection
} from '../src/adminBot/router/helpRenderer';
import type { GroupCapabilities } from '../src/platform/transport/transportTypes';

const messages: Record<string, string> = {
  'feature.title': 'Do As',
  'feature.summary': 'Audited group administration.',
  'topic.members.title': 'Members',
  'topic.members.summary': 'Manage group members.',
  'topic.members.instructions': 'Mention the exact person and confirm the change.',
  'topic.messages.title': 'Messages',
  'topic.messages.summary': 'Manage messages.',
  'topic.assistant.title': 'Ask the assistant',
  'topic.assistant.summary': 'Ask scoped questions.',
  'topic.assistant.execution.enabled': 'Command execution is enabled.',
  'topic.assistant.execution.disabled': 'Command execution is disabled.',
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
  'core.help.nextPagePath': 'Next: /help {path} --page {page}',
  'core.help.previousPageChoice': 'Previous page ({page})',
  'core.help.nextPageChoice': 'Next page ({page})'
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
    actorIdentityId: 'identity-member',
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
    expect(helpNavigationPage(catalog, resolveHelpQuery(catalog, ''), t)).toEqual({
      question: 'Help\nFeatures available here:',
      choices: [{
        label: 'Do As — Audited group administration.',
        query: '--feature doas'
      }, {
        label: 'core.help.formatting.title — core.help.formatting.summary',
        query: '--feature formatting'
      }]
    });
    expect(resolveHelpQuery(catalog, '--feature doas')).toMatchObject({
      kind: 'feature',
      feature: { featureId: 'doas' },
      exact: true
    });
    expect(resolveHelpQuery(catalog, '--topic doas members')).toMatchObject({
      kind: 'topic',
      feature: { featureId: 'doas' },
      topic: { topicId: 'members' },
      exact: true
    });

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

  it('drills through the permitted topic and retains its guidance on the command page', async () => {
    const catalog = await buildHelpCatalog({
      commands: doasCommands(), manifests: [doasManifest()], t,
      availability: availability({
        explainPermission: async ({ action }: { action: string }) => ({ allowed: action === 'doas.membership', reasons: [] })
      })
    });
    const feature = catalog.features.find(node => node.featureId === 'doas')!;
    expect(feature.topics.map(topic => topic.topicId)).toEqual(['members']);
    feature.topics[0]!.guide = ['Check the current member list.'];
    const selection = resolveHelpMenu(catalog, resolveHelpQuery(catalog, '--feature doas'));
    expect(selection).toMatchObject({ kind: 'leaf', leaf: { route: '/doas remove' } });
    expect(helpNavigationPage(catalog, selection, t)).toBeUndefined();
    const text = renderHelpSelection(catalog, selection, t);
    for (const detail of ['Manage group members.', 'Check the current member list.', 'Mention the exact person',
      '/doas remove @person --confirm', 'dangerous · confirmation required']) expect(text).toContain(detail);
  });

  it('keeps a last page with just one visible entry navigable', async () => {
    const commands = Array.from({ length: HELP_PAGE_SIZE }, (_, index) => command(`feature${index}`, '*', {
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
        actorIdentityId: 'identity-member'
      }
    });

    expect(parseHelpQuery('/help --page 2')).toEqual({ query: '', page: 2 });
    const first = renderHelpSelection(catalog, resolveHelpQuery(catalog, ''), localT);
    const secondPage = resolveHelpMenu(catalog, resolveHelpQuery(catalog, '--page=2'));
    const second = renderHelpSelection(catalog, secondPage, localT);
    const secondNavigation = helpNavigationPage(catalog, secondPage, localT);
    expect(first).toContain('Feature 7');
    expect(first).toContain('Next: /help --page 2');
    expect(second).not.toContain('Feature 7');
    expect(second).toContain('1. core.help.formatting.title');
    expect(secondNavigation).toMatchObject({
      question: expect.stringContaining('Page 2/2.'),
      choices: [
        { label: 'core.help.formatting.title — core.help.formatting.summary', query: '--feature formatting' },
        { label: 'Previous page (1)', query: '--page 1' }
      ]
    });
  });

  it('opens a feature with one topic at its list of commands and leaves a guide-only topic readable', async () => {
    const catalog = await buildHelpCatalog({ commands: doasCommands(), manifests: [], t, availability: availability() });
    const feature = catalog.features.find(node => node.featureId === 'doas')!;
    const selection = resolveHelpMenu({ features: [feature] }, { kind: 'root', page: 1, exact: true });
    expect(selection.kind).toBe('topic');
    expect(helpNavigationPage(catalog, selection, t)?.choices.map(choice => choice.query))
      .toEqual(expect.arrayContaining(['/doas remove', '/doas send']));

    const guideOnly = resolveHelpMenu(catalog, resolveHelpQuery(catalog, '--topic formatting styles'));
    expect(guideOnly.kind).toBe('topic');
    expect(helpNavigationPage(catalog, guideOnly, t)).toBeUndefined();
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
      actorIdentityId: 'identity-member',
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

  it('filters instruction topics and renders status instructions from effective boolean config', async () => {
    const manifest = doasManifest();
    manifest.help!.topics!.push({
      topicId: 'assistant',
      titleKey: 'topic.assistant.title',
      summaryKey: 'topic.assistant.summary',
      availability: { requiredConfigBooleanPath: 'assistant.enabled' },
      configBooleanInstructions: [{
        configPath: 'assistant.allowCommandExecution',
        trueKey: 'topic.assistant.execution.enabled',
        falseKey: 'topic.assistant.execution.disabled'
      }]
    });

    const disabled = await buildHelpCatalog({
      commands: doasCommands(),
      manifests: [manifest],
      t,
      availability: availability({
        catalog: {
          listManifests: () => [manifest],
          enabledFor: async () => true,
          configFor: async () => ({ assistant: { enabled: false, allowCommandExecution: true } })
        }
      })
    });
    expect(disabled.features[0]?.topics.map((topic) => topic.topicId)).not.toContain('assistant');

    const visible = await buildHelpCatalog({
      commands: doasCommands(),
      manifests: [manifest],
      t,
      availability: availability({
        catalog: {
          listManifests: () => [manifest],
          enabledFor: async () => true,
          configFor: async () => ({ assistant: { enabled: true, allowCommandExecution: false } })
        }
      })
    });
    const assistant = visible.features[0]?.topics.find((topic) => topic.topicId === 'assistant');
    expect(assistant?.instructions).toContain('Command execution is disabled.');
    expect(assistant?.instructions).not.toContain('Command execution is enabled.');
  });

  it('does not resurrect leaves from an unavailable declared topic in the fallback topic', async () => {
    const manifest = doasManifest();
    const members = manifest.help?.topics?.find((topic) => topic.topicId === 'members');
    members!.availability = { requiredConfigBooleanPath: 'members.enabled' };

    const catalog = await buildHelpCatalog({
      commands: doasCommands(),
      manifests: [manifest],
      t,
      availability: availability({
        catalog: {
          listManifests: () => [manifest],
          enabledFor: async () => true,
          configFor: async () => ({ members: { enabled: false } })
        }
      })
    });

    expect(catalog.features.flatMap((feature) => feature.topics).map((topic) => topic.topicId))
      .not.toContain('members');
    expect(catalog.features.flatMap((feature) => feature.topics).flatMap((topic) => topic.leaves)
      .map((leaf) => leaf.route)).not.toContain('/doas remove');
  });
});

describe('text formatting help', () => {
  const english = collectDefaultLanguageCatalogs().core!;
  const translate: TranslateFn = (key) => english[key.replace(/^core\./, '')] ?? key;

  it('teaches WhatsApp formatting to everyone who can see help, with markers shown as typed', async () => {
    const catalog = await buildHelpCatalog({ commands: [], manifests: [], t: translate, availability: availability() });
    const root = renderHelpSelection(catalog, resolveHelpQuery(catalog, ''), translate);
    expect(root).toContain('Text formatting — Bold, italics, lists and quotes in WhatsApp messages');
    expect(root).toContain('/help formatting');

    const styles = renderHelpSelection(catalog, resolveHelpQuery(catalog, 'formatting styles'), translate);
    expect(styles).toContain('• Bold: ```*text*``` → *text*');
    expect(styles).toContain('• Monospace: 3 backticks on each side → ```text```');
    expect(styles).not.toContain('Requirements');
    expect(styles).toContain('Examples:\n• Type ```*Saturday* at _9:00_, not ~Sunday~```');
    expect(renderHelpSelection(catalog, resolveHelpQuery(catalog, 'formatting lists'), translate)).toContain('• Quote: ```> text```');
    expect(renderHelpSelection(catalog, resolveHelpQuery(catalog, 'formatting shortcuts'), translate)).toContain('Ctrl+Shift+X strikethrough');
    expect(resolveHelpQuery(catalog, 'formatação')).toMatchObject({ kind: 'feature', feature: { featureId: 'core.formatting' } });
  });

});
