import { describe, expect, it, vi } from 'vitest';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';
import { collectDefaultLanguageCatalogs, type TranslateFn } from '../src/platform/i18n';
import { resolveCommandMetadata, type CommandMetadata } from '../src/adminBot/router/commandMetadata';
import type { RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { buildHelpCatalog } from '../src/adminBot/router/helpCatalog';
import { filterAvailableHelpCommands } from '../src/adminBot/router/helpAvailability';
import { parseHelpQuery, resolveHelpMenu, resolveHelpQuery } from '../src/adminBot/router/helpQuery';
import { renderHelpPage } from '../src/adminBot/router/helpRenderer';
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

    const root = renderHelpPage(catalog, resolveHelpQuery(catalog, ''), t).text;
    expect(root).toContain('Do As');
    expect(root).toContain('/help doas');
    expect(root).not.toContain('/doas remove @person');
    expect(renderHelpPage(catalog, resolveHelpQuery(catalog, ''), t).navigation).toEqual({
      question: 'Help\nFeatures available here:',
      choices: [{
        label: 'Do As',
        description: 'Audited group administration.',
        query: '--feature doas'
      }, {
        label: 'core.help.formatting.title',
        description: 'core.help.formatting.summary',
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

    const feature = renderHelpPage(catalog, resolveHelpQuery(catalog, 'doas'), t).text;
    expect(feature).toContain('Messages');
    expect(feature).toContain('Members');
    expect(feature).not.toContain('/doas remove @person');

    const topic = renderHelpPage(catalog, resolveHelpQuery(catalog, 'doas members'), t).text;
    expect(topic).toContain('/doas remove @person [reason] [--confirm]');
    expect(topic).not.toContain('/doas send <text>');

    const leaf = renderHelpPage(catalog, resolveHelpQuery(catalog, '/doas remove'), t).text;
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
    expect(renderHelpPage(catalog, selection, t).navigation).toBeUndefined();
    const text = renderHelpPage(catalog, selection, t).text;
    for (const detail of ['Manage group members.', 'Check the current member list.', 'Mention the exact person',
      '/doas remove @person --confirm', 'dangerous · confirmation required']) expect(text).toContain(detail);
  });

  it('keeps a compact catalog together and paginates long descriptions at entry boundaries', async () => {
    const commands = Array.from({ length: 12 }, (_, index) => command(`feature${index}`, '*', {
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

    const root = resolveHelpQuery(catalog, '');
    const compact = renderHelpPage(catalog, root, localT);
    expect(compact.navigation?.choices).toHaveLength(13);
    expect(compact.navigation?.choices[9]?.query).toBe('--feature feature9');
    expect(compact.text).toContain('*10. Feature 9*\nSummary 9\n/help feature9\n\n*11. Feature 10*');
    expect(compact.text).not.toMatch(/--page|Page \d/);
    expect(renderHelpPage(catalog, resolveHelpQuery(catalog, '--page 2'), localT)).toEqual(compact);

    const large = { features: catalog.features.slice(0, 3).map(feature => ({
      ...feature, summary: '🌿'.repeat(1500)
    })) };
    const first = renderHelpPage(large, resolveHelpMenu(large, root), localT);
    expect(first.navigation?.choices.map(choice => choice.query)).toEqual([
      '--feature feature0', '--feature feature1', '--page 2'
    ]);
    expect(first.text).toContain('/help --page 2');
    expect(parseHelpQuery('/help --page 2')).toEqual({ query: '', page: 2 });
    const second = renderHelpPage(large, resolveHelpMenu(large, resolveHelpQuery(large, '--page=2')), localT);
    expect(second.navigation).toMatchObject({
      question: expect.stringContaining('Page 2/2.'),
      choices: [
        { label: 'Feature 2', query: '--feature feature2' },
        { label: 'Previous page (1)', query: '--page 1' }
      ]
    });
  });

  it('opens a feature with one topic at its list of commands and leaves a guide-only topic readable', async () => {
    const catalog = await buildHelpCatalog({ commands: doasCommands(), manifests: [], t, availability: availability() });
    const feature = catalog.features.find(node => node.featureId === 'doas')!;
    const selection = resolveHelpMenu({ features: [feature] }, { kind: 'root', page: 1, exact: true });
    expect(selection.kind).toBe('topic');
    expect(renderHelpPage(catalog, selection, t).navigation?.choices.map(choice => choice.query))
      .toEqual(expect.arrayContaining(['/doas remove', '/doas send']));

    const guideOnly = resolveHelpMenu(catalog, resolveHelpQuery(catalog, '--topic formatting styles'));
    expect(guideOnly.kind).toBe('topic');
    expect(renderHelpPage(catalog, guideOnly, t).navigation).toBeUndefined();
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
  it('Core API 0.3.77: lists a command whose permission is held by default, unless the policy denies that person', async () => {
    const commands = doasCommands().slice(0, 1);
    commands[0]!.metadata.permissionDefault = 'allow';
    commands[0]!.metadata.requiredBotCapabilities = [];
    const denied = new Set<string>();
    const explainPermission = vi.fn(async (input: { actorIdentityId?: string; permissionAllowedByDefault?: boolean }) => ({
      allowed: input.permissionAllowedByDefault === true && !denied.has(input.actorIdentityId ?? ''),
      reasons: []
    }));
    const context = availability({
      catalog: { listManifests: () => [doasManifest()], enabledFor: async () => true, configFor: async () => ({}) },
      accessPlanes: ['group_member'],
      explainPermission,
      botCapabilities: capabilities()
    });

    await expect(filterAvailableHelpCommands(commands, context)).resolves.toHaveLength(1);
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({ permissionAllowedByDefault: true }));
    denied.add('identity-member');
    await expect(filterAvailableHelpCommands(commands, context)).resolves.toEqual([]);
  });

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
    const root = renderHelpPage(catalog, resolveHelpQuery(catalog, ''), translate).text;
    expect(root).toContain('Text formatting*\nBold, italics, lists and quotes in WhatsApp messages');
    expect(root).toContain('/help formatting');

    const styles = renderHelpPage(catalog, resolveHelpQuery(catalog, 'formatting styles'), translate).text;
    expect(styles).toContain('• Bold: ```*text*``` → *text*');
    expect(styles).toContain('• Monospace: 3 backticks on each side → ```text```');
    expect(styles).not.toContain('Requirements');
    expect(styles).toContain('Examples:\n• Type ```*Saturday* at _9:00_, not ~Sunday~```');
    expect(renderHelpPage(catalog, resolveHelpQuery(catalog, 'formatting lists'), translate).text).toContain('• Quote: ```> text```');
    expect(renderHelpPage(catalog, resolveHelpQuery(catalog, 'formatting shortcuts'), translate).text).toContain('Ctrl+Shift+X strikethrough');
    expect(resolveHelpQuery(catalog, 'formatação')).toMatchObject({ kind: 'feature', feature: { featureId: 'core.formatting' } });
  });

});
