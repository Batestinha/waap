import { PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { CommandRouter, type CommandContext, type CommandResult } from '../src/adminBot/router/commandRouter';
import { HelpCommand, type HelpCommandOptions } from '../src/adminBot/router/help';
import { HelpNavigationPrompt, HELP_NAVIGATION_PROMPT_PURPOSE } from '../src/adminBot/router/helpNavigationPrompt';
import type { FlowEngine, FlowPromptLock } from '../src/adminBot/flows/flowEngine';
import { PrivateManagedTargetResolver } from '../src/adminBot/router/privateManagedTargetResolver';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { IdentityAddressTestDouble, testMessageActor } from './identityAddressTestDouble';

const identityAddresses = new IdentityAddressTestDouble([{ wid: 'person@c.us' }]);
const resolveStableIdentityById = (identityId: string) => identityAddresses.resolveStableIdentityById(identityId);

describe('private scoped help target selection', () => {
  it('keeps deterministic core help available with zero managed targets', async () => {
    const helper = helpFixture([]);
    const result = await helper.command.handle(context(['/status']));
    expect(result.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Usage: /status') });
  });

  it('automatically uses one human-readable managed target', async () => {
    const helper = helpFixture([
      group('family', 'family@g.us', 'Family Dinner', 'scope-family')
    ]);
    const result = await helper.command.handle(context(['/status']));
    expect(result.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Usage: /status') });
    expect(helper.scopes.resolveGroupScopes).toHaveBeenCalledWith('family@g.us');
  });

  it('defers multiple scopes to the shared private target flow and preserves the help query on resume', async () => {
    const helper = helpFixture([
      group('announcements', 'announcements@g.us', 'Announcements', 'scope-community', 'community@g.us'),
      group('community', 'community@g.us', 'Neighbourhood', 'scope-community'),
      group('work', 'work@g.us', 'Work Team', 'scope-work')
    ], ['announcements', 'work']);

    const ambiguous = await helper.command.handle(context(['/status']));
    expect(ambiguous).toMatchObject({
      handled: true,
      response: { kind: 'none' },
      privateManagedTargetSelection: {
        choices: [
          { label: 'Neighbourhood' },
          { label: 'Work Team' }
        ]
      }
    });

    const selectedFromPoll = await helper.command.handle(context(
      ['/status'],
      ambiguous.privateManagedTargetSelection?.choices[0]?.id
    ));
    expect(selectedFromPoll.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Usage: /status')
    });

    const selectedCommunity = await helper.command.handle(context(['Neighbourhood', '/status']));
    expect(selectedCommunity.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Usage: /status')
    });
    const selectedChildAlias = await helper.command.handle(context(['Announcements', '/status']));
    expect(selectedChildAlias.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Usage: /status')
    });
  });

  it('rejects a stale or forged private target selected outside the current caller catalog', async () => {
    const helper = helpFixture([
      group('family', 'family@g.us', 'Family Dinner', 'scope-family'),
      group('work', 'work@g.us', 'Work Team', 'scope-work')
    ]);

    const result = await helper.command.handle(context(['/status'], 'scope-stale:stale@g.us'));

    expect(result.text).toBe('That managed group or community is no longer available.');
    expect(result.privateManagedTargetSelection).toBeUndefined();
  });

  it('lets a platform admin explicitly inspect a managed target by human name', async () => {
    const helper = helpFixture([
      group('family', 'family@g.us', 'Family Dinner', 'scope-family')
    ], undefined, ['bot_admin', 'group_member']);

    const platform = await helper.command.handle(context(['/status']));
    expect(platform.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Usage: /status') });

    helper.scopes.resolveGroupScopes.mockClear();
    const scoped = await helper.command.handle(context(['Family', 'Dinner', '/status']));
    expect(scoped.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Usage: /status') });
    expect(helper.scopes.resolveGroupScopes).toHaveBeenCalledWith('family@g.us');
  });

  it('continues a selected multi-scope help poll as localized hierarchical navigation', async () => {
    const presentNavigation = vi.fn().mockResolvedValue(undefined);
    const resolveScopedTranslation = vi.fn(async () => ({
      locale: 'pt-PT',
      t: translatePt
    }));
    const helper = helpFixture([
      group('family', 'family@g.us', 'Family Dinner', 'scope-family'),
      group('work', 'work@g.us', 'Work Team', 'scope-work')
    ], undefined, ['group_member'], {
      presentNavigation,
      resolveScopedTranslation
    });

    const initial = await helper.command.handle(context([]));
    const selectedTargetId = initial.privateManagedTargetSelection?.choices
      .find((choice) => choice.label === 'Work Team')?.id;
    expect(selectedTargetId).toBe('scope-work:work@g.us');

    const result = await helper.command.handle(context([], selectedTargetId));

    expect(result.response).toEqual({ kind: 'none' });
    expect(resolveScopedTranslation).toHaveBeenCalledWith(expect.objectContaining({
      unitId: 'scope-work'
    }));
    expect(presentNavigation).toHaveBeenCalledWith(expect.objectContaining({
      privateManagedTargetId: 'scope-work:work@g.us',
      t: translatePt,
      page: {
        question: 'Ajuda\nFuncionalidades disponíveis aqui:',
        choices: [{
          label: 'Estado',
          description: 'Ver o estado.',
          query: '--feature status'
        }, {
          label: 'core.help.formatting.title',
          description: 'core.help.formatting.summary',
          query: '--feature formatting'
        }]
      }
    }));
  });

  it('opens the only command from a quoted choice in the selected scope and locale', async () => {
    let promptHandler: ((
      lock: FlowPromptLock,
      transport: MockTransportAdapter
    ) => Promise<boolean | void> | boolean | void) | undefined;
    const promptChoice = vi.fn().mockImplementation(async () => ({
      flowPromptId: `help-prompt-${promptChoice.mock.calls.length}`,
      messageIds: [`help-message-${promptChoice.mock.calls.length}`]
    }));
    let persistedLock: FlowPromptLock | undefined;
    const engine = {
      registerPromptHandler: vi.fn((
        _purpose: string,
        handler: typeof promptHandler
      ) => {
        promptHandler = handler;
      }),
      cancelPromptBySubject: vi.fn().mockResolvedValue(0),
      promptChoice,
      listActiveStandalonePrompts: vi.fn().mockResolvedValue([]),
      cancelStandalonePromptIds: vi.fn().mockResolvedValue(0),
      listOpenPromptIds: vi.fn().mockResolvedValue([]),
      listLockedPromptLocks: vi.fn().mockResolvedValue([]),
      getLockedPromptLock: vi.fn(async () => persistedLock),
      acknowledgePromptLock: vi.fn(async () => {
        persistedLock = undefined;
        return true;
      }),
      reconcilePrompt: vi.fn().mockResolvedValue([]),
      dispatchPromptObservationResults: vi.fn().mockResolvedValue(undefined)
    } as unknown as FlowEngine;
    const navigatedTargets: Array<string | undefined> = [];
    let reply: CommandResult['response'];
    let helper!: ReturnType<typeof helpFixture>;
    const navigation = new HelpNavigationPrompt(engine, async (input) => {
      navigatedTargets.push(input.privateManagedTargetId);
      const wildcardCommand = input.command.subcommand
        ? {
            ...input.command,
            subcommand: undefined,
            args: [input.command.subcommand, ...input.command.args]
          }
        : input.command;
      const result = await helper.command.handle({
        ...context(wildcardCommand.args, input.privateManagedTargetId),
        message: input.message,
        actor: input.actor,
        command: wildcardCommand
      });
      reply = result.response;
    }, 'runtime-1', resolveStableIdentityById);
    helper = helpFixture([
      group('family', 'family@g.us', 'Family Dinner', 'scope-family'),
      group('work', 'work@g.us', 'Work Team', 'scope-work')
    ], undefined, ['group_member'], {
      presentNavigation: (input) => navigation.start(input),
      resolveScopedTranslation: async () => ({ locale: 'pt-PT', t: translatePt })
    });

    const initial = await helper.command.handle(context([]));
    const selectedTargetId = initial.privateManagedTargetSelection?.choices
      .find((choice) => choice.label === 'Work Team')?.id;
    await helper.command.handle(context([], selectedTargetId));
    const rootPrompt = promptChoice.mock.calls[0]?.[0];

    expect(rootPrompt).toMatchObject({
      question: 'Ajuda\nFuncionalidades disponíveis aqui:',
      options: [
        { id: '--feature status', label: 'Estado', description: 'Ver o estado.' },
        { id: '--feature formatting', label: 'core.help.formatting.title', description: 'core.help.formatting.summary' }
      ]
    });
    persistedLock = {
      flowPromptId: 'help-prompt-1',
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: rootPrompt?.subjectType,
      subjectId: rootPrompt?.subjectId,
      voterIdentityId: 'identity:person@c.us',
      voterWid: 'person@c.us',
      selectedOptions: [{
        id: '--feature status',
        label: 'Estado — Ver o estado.',
        number: 1,
        suppressLockNotice: true
      }],
      selectionRule: PollSelectionRule.SINGLE
    };
    await promptHandler?.(persistedLock!, new MockTransportAdapter());

    expect(navigatedTargets).toEqual(['scope-work:work@g.us']);
    expect(promptChoice).toHaveBeenCalledTimes(1);
    expect(reply).toMatchObject({ kind: 'text', text: expect.stringContaining('Utilização: /status') });
  });

  it('does not expose a caller-specific group catalog when private delivery fails', async () => {
    const helper = helpFixture([
      group('work', 'work@g.us', 'Work Team', 'scope-work')
    ], undefined, ['group_member'], {
      presentNavigation: vi.fn().mockRejectedValue(new Error('private delivery failed')),
      resolveScopedTranslation: async () => ({ locale: 'pt-PT', t: translatePt })
    });
    const groupMessage: NormalizedMessage = {
      ...message(),
      chatId: 'work@g.us',
      context: 'group'
    };

    const result = await helper.command.handle({
      ...context([]),
      message: groupMessage
    });

    expect(result.response).toEqual({
      kind: 'text',
      text: 'Não consegui enviar a tua ajuda contextualizada em privado. Envia /help numa mensagem direta para este bot.',
      chatId: 'work@g.us',
      disablePrivateDeliveryFallback: true
    });
    expect(JSON.stringify(result)).not.toContain('Estado');
  });
});

interface GroupFixture {
  id: string;
  chatId: string;
  displayName: string;
  unitId: string;
  linkedParentChatId?: string | undefined;
}

function helpFixture(
  groups: GroupFixture[],
  accessibleIds = groups.map((candidate) => candidate.id),
  accessPlanes: Array<'bot_admin' | 'group_member'> = ['group_member'],
  options: Pick<HelpCommandOptions, 'presentNavigation' | 'resolveScopedTranslation'> = {}
) {
  const byChatId = new Map(groups.map((candidate) => [candidate.chatId, candidate]));
  const db = {
    whatsAppSession: { findFirst: vi.fn(async () => null) },
    waIdentity: { findUnique: vi.fn(async () => null) },
    groupRegistry: {
      findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { chatId: string } } }) => {
        const candidate = byChatId.get(where.runtimeBindingId_chatId.chatId);
        return candidate ? {
          id: candidate.id,
          chatId: candidate.chatId,
          displayName: candidate.displayName,
          enrollmentStatus: 'ENROLLED',
          coverage: [{ unitId: candidate.unitId, botProfileId: candidate.unitId }],
          communityMetadata: candidate.linkedParentChatId
            ? { linkedParentChatId: candidate.linkedParentChatId }
            : null
        } : null;
      })
    }
  };
  const access = {
    managedGroupTargetsForIdentityId: vi.fn(async () => groups
      .filter((candidate) => accessibleIds.includes(candidate.id))
      .map((candidate) => ({
        groupId: candidate.id,
        groupWid: candidate.chatId,
        displayName: candidate.displayName
    }))),
    hasCurrentManagedGroupMembership: vi.fn(async () => true),
    syncManagedGroupParticipants: vi.fn(async () => undefined),
    rememberManagedGroupParticipantForIdentity: vi.fn(async () => undefined)
  };
  const scopes = {
    resolveGroupScopes: vi.fn(async (groupWid: string) => {
      const candidate = byChatId.get(groupWid);
      return candidate ? [{
        unitId: candidate.unitId,
        groupId: candidate.id,
        groupWid: candidate.chatId,
        groupDisplayName: candidate.displayName,
        managementMode: 'MANAGE' as const
      }] : [];
    })
  };
  const resolver = new PrivateManagedTargetResolver(db as never, access as never, scopes, 'runtime-1');
  const router = new CommandRouter({} as never);
  router.register('status', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      familyKey: 'test.status.family',
      usage: '/status',
      descriptionKey: 'test.status.description'
    }
  }, async () => ({ handled: true }));
  const command = new HelpCommand(router, {
    db: db as never,
    access: access as never,
    knownAccounts: {
      classifyIdentity: vi.fn(async () => ({
        known: true,
        type: 'bot_group',
        accessPlanes
      }))
    } as never,
    whatsAppAccountId: 'account-1',
    runtimeBindingId: 'runtime-1',
    privateManagedTargetResolver: resolver,
    explainPermission: async () => ({ allowed: false, reasons: [] }),
    hasCurrentManagedGroupMembership: async () => true,
    ...options
  });
  return { command, db, access, scopes };
}

function context(args: string[], privateManagedTargetId?: string): CommandContext {
  return {
    message: message(),
    actor: testMessageActor('person@c.us', ['person@lid', 'person@c.us'], {
      deliveryChatId: 'person@c.us'
    }),
    command: {
      namespace: 'help',
      args,
      rawArgs: args.join(' '),
      rawBody: ['/help', ...args].join(' '),
      mentions: []
    },
    transport: new MockTransportAdapter(),
    locale: 'en',
    t: translate,
    targets: {},
    remainingArgs: args,
    ...(privateManagedTargetId ? { privateManagedTargetId } : {})
  } as CommandContext;
}

function message(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'person@c.us',
    authorWid: 'person@c.us',
    senderWid: 'person@c.us',
    fromMe: false,
    timestamp: new Date('2026-08-01T12:00:00.000Z'),
    type: 'chat',
    body: '/help',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function translate(key: string, params: Record<string, unknown> = {}): string {
  const messages: Record<string, string> = {
    'test.status.family': 'Status',
    'test.status.description': 'Show status.',
    'core.help.noneAvailable': 'No help.',
    'core.help.indexTitle': 'Help',
    'core.help.indexIntro': 'Features:',
    'core.help.fallbackTopicTitle': 'Commands',
    'core.help.fallbackTopicSummary': 'Commands.',
    'core.help.usageLabel': 'Usage',
    'core.help.instructionsLabel': 'Requirements',
    'core.help.examplesLabel': 'Examples',
    'core.help.dangerousLabel': 'dangerous',
    'core.help.confirmationLabel': 'confirmation required',
    'core.help.pageLabel': 'Page {page}/{pages}.',
    'core.help.nextPageRoot': 'Next {page}',
    'core.help.nextPagePath': 'Next {path} {page}',
    'core.help.matchesTitle': 'Matches {query}',
    'core.guard.privateManagedTargetUnavailable': 'That managed group or community is no longer available.'
  };
  return Object.entries(params).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    messages[key] ?? key
  );
}

function translatePt(key: string, params: Record<string, unknown> = {}): string {
  const messages: Record<string, string> = {
    'test.status.family': 'Estado',
    'test.status.description': 'Ver o estado.',
    'core.help.noneAvailable': 'Sem ajuda.',
    'core.help.indexTitle': 'Ajuda',
    'core.help.indexIntro': 'Funcionalidades disponíveis aqui:',
    'core.help.fallbackTopicTitle': 'Comandos',
    'core.help.fallbackTopicSummary': 'Comandos disponíveis.',
    'core.help.usageLabel': 'Utilização',
    'core.help.instructionsLabel': 'Requisitos',
    'core.help.examplesLabel': 'Exemplos',
    'core.help.dangerousLabel': 'perigoso',
    'core.help.confirmationLabel': 'confirmação obrigatória',
    'core.help.pageLabel': 'Página {page}/{pages}.',
    'core.help.nextPageRoot': 'Seguinte {page}',
    'core.help.nextPagePath': 'Seguinte {path} {page}',
    'core.help.previousPageChoice': 'Página anterior ({page})',
    'core.help.nextPageChoice': 'Página seguinte ({page})',
    'core.help.privateDeliveryFailed': 'Não consegui enviar a tua ajuda contextualizada em privado. Envia /help numa mensagem direta para este bot.',
    'core.help.matchesTitle': 'Resultados {query}'
  };
  return Object.entries(params).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    messages[key] ?? key
  );
}

function group(
  id: string,
  chatId: string,
  displayName: string,
  unitId: string,
  linkedParentChatId?: string
): GroupFixture {
  return { id, chatId, displayName, unitId, ...(linkedParentChatId ? { linkedParentChatId } : {}) };
}
