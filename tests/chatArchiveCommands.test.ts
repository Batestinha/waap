import { FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { registerChatArchiveCommands } from '../src/adminBot/commands/chatArchiveCommands';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import type {
  FlowEngine,
  FlowPromptLock,
  FlowPromptLockHandler,
  FlowSessionSnapshot
} from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition, FlowState } from '../src/adminBot/flows/flowTypes';
import type {
  ChatArchiveChatSummary,
  ChatArchiveExportDocument,
  ChatArchiveExportFormat,
  ChatArchiveSearchResult
} from '../src/platform/chatArchive';
import { testMessageActor } from './identityAddressTestDouble';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';

const ACTOR_WID = '351900000001@c.us';

describe('chat archive commands', () => {
  it('registers only /chatarchive routes and leaves every removed route unknown', async () => {
    const harness = createHarness();
    const router = registeredRouter(harness.services);

    expect(router.listCommands().map(({ namespace, subcommand }) => ({ namespace, subcommand })))
      .toEqual([
        { namespace: 'chatarchive', subcommand: 'search' },
        { namespace: 'chatarchive', subcommand: '*' }
      ]);
    expect(router.listCommands().map(({ metadata }) => ({
      conversation: metadata.conversation,
      mutation: metadata.mutation
    }))).toEqual([
      { conversation: 'group_ack_then_private', mutation: 'durable' },
      { conversation: 'group_ack_then_private', mutation: 'durable' }
    ]);

    for (const body of [
      '/archive chats',
      '/archive search roadmap',
      '/archive export',
      '/history fetch'
    ]) {
      await expect(route(router, new MockTransportAdapter(), body)).resolves.toMatchObject({
        handled: false
      });
    }
    expect(harness.flow.startFlowForIdentity).not.toHaveBeenCalled();
    expect(harness.flow.startPrivateContinuation).not.toHaveBeenCalled();
  });

  it('starts a single-scope archive picker with archive and PDF/HTML choices', async () => {
    const chats = [
      archiveChat('launch@g.us', 'Launch Group', 12),
      archiveChat('ops@g.us', 'Operations', 7)
    ];
    const harness = createHarness({
      chats,
      scopes: [{ scopeId: 'scope-main', scopeName: 'Main', chatIds: chats.map((chat) => chat.chatId) }]
    });
    const router = registeredRouter(harness.services);

    await expect(route(router, new MockTransportAdapter(), '/chatarchive')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'none' }
    });

    expect(harness.flow.startPrivateContinuation).not.toHaveBeenCalled();
    expect(harness.flow.startFlowForIdentity).toHaveBeenCalledOnce();
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    expect(start).toMatchObject({
      startStepId: 'archives',
      scopeId: 'scope-main',
      initialPromptPreface: 'Select the archive or archives you want to download.',
      actorIdentityId: `identity:${ACTOR_WID}`,
      externalIdempotencyKey: `chatarchive:browse:identity:${ACTOR_WID}:msg-1`,
      origin: { chatId: ACTOR_WID, context: 'private' }
    });
    expect(start.initialData.scope).toEqual(['scope-main']);

    const archiveOptions = start.definition.steps.archives?.optionsForState?.(
      flowState('archives', start.initialData)
    );
    expect(archiveOptions).toEqual([
      { label: 'Launch Group — 12 archived messages', value: 'launch@g.us' },
      { label: 'Operations — 7 archived messages', value: 'ops@g.us' }
    ]);
    const formatOptions = start.definition.steps.format?.optionsForState?.(
      flowState('format', start.initialData)
    );
    expect(formatOptions).toEqual([
      { label: 'PDF', value: 'pdf' },
      { label: 'HTML', value: 'html' }
    ]);
  });

  it.each([
    '/chatarchive',
    '/chatarchive search roadmap'
  ])('fails closed for an explicitly empty readable-chat set: %s', async (body) => {
    const harness = createHarness({ readable: { kind: 'some', chatIds: [] } });
    const router = registeredRouter(harness.services);

    await expect(route(router, new MockTransportAdapter(), body)).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'No archived chats are available to you.' }
    });
    expect(harness.archive.listChats).not.toHaveBeenCalled();
    expect(harness.archive.search).not.toHaveBeenCalled();
    expect(harness.access.readableScopesForActor).not.toHaveBeenCalled();
    expect(harness.flow.startFlowForIdentity).not.toHaveBeenCalled();
    expect(harness.flow.startPrivateContinuation).not.toHaveBeenCalled();
  });

  it('disambiguates multiple scopes in a private continuation from a group', async () => {
    const chats = [
      archiveChat('alpha@g.us', 'Alpha Group', 4),
      archiveChat('beta@g.us', 'Beta Group', 6)
    ];
    const harness = createHarness({
      chats,
      scopes: [
        { scopeId: 'scope-alpha', scopeName: 'Alpha scope', chatIds: ['alpha@g.us'] },
        { scopeId: 'scope-beta', scopeName: 'Beta scope', chatIds: ['beta@g.us'] }
      ]
    });
    const router = registeredRouter(harness.services);
    const transport = new MockTransportAdapter();

    await expect(route(router, transport, '/chatarchive', {
      chatId: 'alpha@g.us',
      context: 'group'
    })).resolves.toMatchObject({
      handled: true,
      response: {
        kind: 'text',
        text: 'I sent you a private message to choose and download the archives.'
      }
    });

    expect(harness.flow.startFlowForIdentity).not.toHaveBeenCalled();
    expect(harness.flow.startPrivateContinuation).toHaveBeenCalledOnce();
    const start = privateFlowStart(harness.flow.startPrivateContinuation.mock.calls[0]?.[0]);
    expect(start).toMatchObject({
      startStepId: 'scope',
      recipientWid: ACTOR_WID,
      originMessage: { chatId: 'alpha@g.us', context: 'group' }
    });
    expect(start).not.toHaveProperty('scopeId');

    const initialState = flowState('scope', start.initialData);
    expect(start.definition.steps.scope?.optionsForState?.(initialState)).toEqual([
      { label: 'Alpha scope', value: 'scope-alpha' },
      { label: 'Beta scope', value: 'scope-beta' }
    ]);
    expect(start.definition.steps.archives?.optionsForState?.(initialState)).toEqual([]);
    expect(start.definition.steps.archives?.optionsForState?.(flowState('archives', {
      ...start.initialData,
      scope: ['scope-beta']
    }))).toEqual([
      { label: 'Beta Group — 6 archived messages', value: 'beta@g.us' }
    ]);
    expect(transport.sentMessages).toEqual([]);
  });

  it('uses an exact group-title prefix as a chat filter and otherwise searches all readable chats', async () => {
    const chats = [
      archiveChat('launch@g.us', 'Launch Group', 12),
      archiveChat('other@g.us', 'Other Group', 9)
    ];
    const searchResults = [
      archiveSearchResult('launch@g.us', 'Launch Group', 'roadmap launch notes'),
      archiveSearchResult('other@g.us', 'Other Group', 'roadmap review notes')
    ];
    const harness = createHarness({
      chats,
      searchResults,
      scopes: [{ scopeId: 'scope-main', scopeName: 'Main', chatIds: chats.map((chat) => chat.chatId) }]
    });
    const router = registeredRouter(harness.services);

    await route(router, new MockTransportAdapter(), '/chatarchive search "Launch Group" roadmap');
    expect(harness.archive.search).toHaveBeenNthCalledWith(1, {
      query: 'roadmap',
      chatIds: ['launch@g.us'],
      limit: 100
    });
    const exactStart = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    expect(pendingCandidates(exactStart.initialData)).toEqual([
      expect.objectContaining({ chatId: 'launch@g.us' })
    ]);
    expect(exactStart.initialPromptPreface).toContain('1 archived message(s) matched “roadmap”');

    await route(router, new MockTransportAdapter(), '/chatarchive search roadmap');
    expect(harness.archive.search).toHaveBeenNthCalledWith(2, {
      query: 'roadmap',
      chatIds: ['launch@g.us', 'other@g.us'],
      limit: 100
    });
    const allStart = flowStart(harness.flow.startFlowForIdentity.mock.calls[1]?.[0]);
    expect(pendingCandidates(allStart.initialData).map((candidate) => candidate.chatId)).toEqual([
      'launch@g.us',
      'other@g.us'
    ]);
    expect(allStart.initialPromptPreface).toContain('2 archived message(s) matched “roadmap”');
  });

  it('does not treat a partial group-title prefix as a selector', async () => {
    const chats = [
      archiveChat('launch@g.us', 'Launch Group', 12),
      archiveChat('other@g.us', 'Other Group', 9)
    ];
    const harness = createHarness({
      chats,
      searchResults: [archiveSearchResult('launch@g.us', 'Launch Group', 'Launch roadmap notes')],
      scopes: [{ scopeId: 'scope-main', scopeName: 'Main', chatIds: chats.map((chat) => chat.chatId) }]
    });
    const router = registeredRouter(harness.services);

    await route(router, new MockTransportAdapter(), '/chatarchive search Launch roadmap');

    expect(harness.archive.search).toHaveBeenCalledWith({
      query: 'Launch roadmap',
      chatIds: ['launch@g.us', 'other@g.us'],
      limit: 100
    });
  });

  it('keeps duplicate exact titles separated by scope and qualifies their archive options', async () => {
    const chats = [
      archiveChat('launch-alpha@g.us', 'Launch Group', 12),
      archiveChat('launch-beta@g.us', 'Launch Group', 9)
    ];
    const harness = createHarness({
      chats,
      searchResults: chats.map((chat) => archiveSearchResult(
        chat.chatId,
        'Launch Group',
        `roadmap notes for ${chat.chatId}`
      )),
      scopes: [
        { scopeId: 'scope-alpha', scopeName: 'Alpha scope', chatIds: ['launch-alpha@g.us'] },
        { scopeId: 'scope-beta', scopeName: 'Beta scope', chatIds: ['launch-beta@g.us'] }
      ]
    });
    const router = registeredRouter(harness.services);

    await route(router, new MockTransportAdapter(), '/chatarchive search "Launch Group" roadmap');

    expect(harness.archive.search).toHaveBeenCalledWith({
      query: 'roadmap',
      chatIds: ['launch-alpha@g.us', 'launch-beta@g.us'],
      limit: 100
    });
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    expect(start.startStepId).toBe('scope');
    const state = flowState('scope', start.initialData);
    expect(start.definition.steps.scope?.optionsForState?.(state)).toEqual([
      { label: 'Alpha scope', value: 'scope-alpha' },
      { label: 'Beta scope', value: 'scope-beta' }
    ]);
    expect(pendingCandidates(start.initialData)).toEqual([
      expect.objectContaining({
        chatId: 'launch-alpha@g.us',
        label: expect.stringContaining('Launch Group (launch-alpha@g.us)')
      }),
      expect.objectContaining({
        chatId: 'launch-beta@g.us',
        label: expect.stringContaining('Launch Group (launch-beta@g.us)')
      })
    ]);
  });

  it.each([
    { format: 'pdf' as const, filename: 'launch-archive.pdf', mimeType: 'application/pdf' },
    { format: 'html' as const, filename: 'launch-archive.html', mimeType: 'text/html; charset=utf-8' }
  ])('exports and sends a selected $format archive when the flow completes', async ({
    format,
    filename,
    mimeType
  }) => {
    const harness = createHarness();
    registeredRouter(harness.services);
    harness.flow.getSessionSnapshot.mockResolvedValue(completedSnapshot(format));
    harness.exporter.exportChat.mockResolvedValue({
      filename,
      mimeType,
      buffer: Buffer.from(`${format}-archive`),
      messageCount: 12,
      chatTitle: 'Launch Group',
      format
    });
    const transport = new MockTransportAdapter();

    await expect(harness.flow.completionHandler()(completionLock(), transport)).resolves.toBe(true);

    expect(harness.exporter.exportChat).toHaveBeenCalledWith({
      actorWid: ACTOR_WID,
      chatId: 'launch@g.us',
      policy: { communityMemberAccess: true },
      format
    });
    expect(transport.sentMessages).toEqual([
      {
        chatId: ACTOR_WID,
        kind: 'document',
        payload: {
          filename,
          mimeType,
          options: {
            idempotencyKey: `chatarchive:flow-1:${format}:launch@g.us`
          }
        }
      },
      {
        chatId: ACTOR_WID,
        kind: 'text',
        payload: {
          text: `Sent 1 ${format.toUpperCase()} archive file(s).`,
          options: {
            idempotencyKey: 'chatarchive:flow-1:summary'
          }
        }
      }
    ]);
    expect(harness.flow.acknowledgePromptLock).toHaveBeenCalledWith('prompt-1');
    expect(harness.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'chat.archive.download.complete',
      scopeId: 'scope-main',
      targetJson: { chatIds: ['launch@g.us'], format }
    }));
  });
});

function registeredRouter(services: ReturnType<typeof createHarness>['services']): CommandRouter {
  const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
  registerChatArchiveCommands(router, services as never);
  return router;
}

function createHarness(input: {
  readable?: { kind: 'some'; chatIds: string[] } | { kind: 'all'; reason: 'bot-admin' };
  chats?: ChatArchiveChatSummary[];
  scopes?: Array<{ scopeId: string; scopeName: string; chatIds: string[] }>;
  searchResults?: ChatArchiveSearchResult[];
} = {}) {
  const chats = input.chats ?? [archiveChat('launch@g.us', 'Launch Group', 12)];
  const searchResults = input.searchResults ?? [];
  const flow = createFlowDouble();
  const access = {
    readableChatsForActor: vi.fn(async () => input.readable ?? ({
      kind: 'some' as const,
      chatIds: chats.map((chat) => chat.chatId)
    })),
    readableScopesForActor: vi.fn(async () => input.scopes ?? [{
      scopeId: 'scope-main',
      scopeName: 'Main',
      chatIds: chats.map((chat) => chat.chatId)
    }])
  };
  const archive = {
    listChats: vi.fn(async () => chats),
    search: vi.fn(async (searchInput: { chatIds?: string[] | undefined }) => {
      const selected = searchInput.chatIds ? new Set(searchInput.chatIds) : undefined;
      return searchResults.filter((result) => !selected || selected.has(result.chatId));
    })
  };
  const exporter = {
    exportChat: vi.fn<(input: unknown) => Promise<ChatArchiveExportDocument>>(async () => ({
      filename: 'launch-archive.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('pdf-archive'),
      messageCount: 12,
      chatTitle: 'Launch Group',
      format: 'pdf' as const
    }))
  };
  const runtimeConfig = {
    chatArchivePolicy: vi.fn(async () => ({ communityMemberAccess: true }))
  };
  const audit = { record: vi.fn(async () => undefined) };
  return {
    flow,
    access,
    archive,
    exporter,
    runtimeConfig,
    audit,
    services: {
      archive,
      access,
      exporter,
      runtimeConfig,
      config: {},
      flowEngine: flow.engine,
      audit
    }
  };
}

function createFlowDouble() {
  let completion: FlowPromptLockHandler | undefined;
  const register = vi.fn();
  const registerPromptHandler = vi.fn((
    _purpose: string,
    handler: FlowPromptLockHandler
  ) => {
    completion = handler;
  });
  const startFlowForIdentity = vi.fn<(input: unknown) => Promise<Record<string, never>>>(async () => ({}));
  const startPrivateContinuation = vi.fn<(input: unknown) => Promise<Record<string, never>>>(async () => ({}));
  const getLockedPromptLock = vi.fn(async (flowPromptId: string) => (
    flowPromptId === 'prompt-1' ? completionLock() : undefined
  ));
  const getSessionSnapshot = vi.fn<() => Promise<FlowSessionSnapshot | undefined>>(async () => undefined);
  const acknowledgePromptLock = vi.fn(async () => undefined);
  const engine = {
    register,
    registerPromptHandler,
    startFlowForIdentity,
    startPrivateContinuation,
    getLockedPromptLock,
    getSessionSnapshot,
    acknowledgePromptLock
  } as unknown as FlowEngine;
  return {
    engine,
    register,
    registerPromptHandler,
    startFlowForIdentity,
    startPrivateContinuation,
    getLockedPromptLock,
    getSessionSnapshot,
    acknowledgePromptLock,
    completionHandler(): FlowPromptLockHandler {
      if (!completion) throw new Error('Chat archive completion handler was not registered.');
      return completion;
    }
  };
}

interface CapturedFlowStart {
  definition: FlowDefinition;
  startStepId: string;
  initialData: Record<string, unknown>;
  initialPromptPreface: string;
  actorIdentityId?: string | undefined;
  externalIdempotencyKey?: string | undefined;
  origin?: { chatId: string; context: 'private' | 'group' } | undefined;
  scopeId?: string | undefined;
}

interface CapturedPrivateFlowStart extends CapturedFlowStart {
  recipientWid: string;
  originMessage: NormalizedMessage;
}

function flowStart(value: unknown): CapturedFlowStart {
  return value as CapturedFlowStart;
}

function privateFlowStart(value: unknown): CapturedPrivateFlowStart {
  return value as CapturedPrivateFlowStart;
}

function flowState(currentStepId: string, data: Record<string, unknown>): FlowState {
  return { currentStepId, history: [], data };
}

function pendingCandidates(data: Record<string, unknown>): Array<{ chatId: string; label: string }> {
  return (data.pending as { candidates: Array<{ chatId: string; label: string }> }).candidates;
}

function completedSnapshot(format: Extract<ChatArchiveExportFormat, 'pdf' | 'html'>): FlowSessionSnapshot {
  return {
    id: 'flow-1',
    flowType: 'core.chatarchive.download.v1',
    status: FlowSessionStatus.COMPLETED,
    chatId: ACTOR_WID,
    conversationChatId: ACTOR_WID,
    identityId: 'identity-member',
    scopeId: 'scope-main',
    expiresAt: new Date('2026-08-14T12:00:00.000Z'),
    state: flowState('format', {
      pending: {
        version: 1,
        actorWid: ACTOR_WID,
        mode: 'browse',
        candidates: [{ chatId: 'launch@g.us', label: 'Launch Group' }],
        scopeChoices: [{
          scopeId: 'scope-main',
          label: 'Main',
          chatIds: ['launch@g.us']
        }],
        copy: {
          scopePrompt: 'Choose scope.',
          archivesPrompt: 'Choose archives.',
          formatPrompt: 'Choose format.',
          htmlLabel: 'HTML',
          pdfLabel: 'PDF',
          invalidSelection: 'Invalid selection.',
          sent: 'Sent {count} {format} archive file(s).',
          partial: 'Sent {sent}; {failed} failed: {archives}.',
          failed: 'Failed: {archives}.'
        }
      },
      scope: ['scope-main'],
      archives: ['launch@g.us'],
      format: [format]
    })
  };
}

function completionLock(): FlowPromptLock {
  return {
    flowPromptId: 'prompt-1',
    purpose: 'flow.core.chatarchive.download.v1.format',
    flowSessionId: 'flow-1',
    stepId: 'format',
    voterIdentityId: 'identity-member',
    voterWid: ACTOR_WID,
    selectedOptions: [],
    selectionRule: PollSelectionRule.SINGLE
  };
}

function archiveChat(
  chatId: string,
  chatDisplayName: string,
  archivedMessageCount: number
): ChatArchiveChatSummary {
  return {
    chatId,
    chatDisplayName,
    context: 'group',
    archivedMessageCount,
    retired: false
  };
}

function archiveSearchResult(
  chatId: string,
  chatDisplayName: string,
  bodyText: string
): ChatArchiveSearchResult {
  return {
    searchDocumentId: `search:${chatId}`,
    waMessageId: `wa:${chatId}`,
    waMsgId: `wa:${chatId}`,
    chatId,
    chatDisplayName,
    authorWid: 'author@c.us',
    fromMe: false,
    timestamp: new Date('2026-08-14T10:00:00.000Z'),
    messageType: 'chat',
    hasMedia: false,
    bodyText,
    mentions: [],
    reactions: []
  };
}

async function route(
  router: CommandRouter,
  transport: MockTransportAdapter,
  body: string,
  overrides: Partial<NormalizedMessage> = {}
) {
  const command = parseCommand(body);
  if (!command) throw new Error(`Failed to parse command: ${body}`);
  return router.route({
    message: message(body, overrides),
    command,
    transport,
    actor: testMessageActor(ACTOR_WID)
  });
}

function message(body: string, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'msg-1',
    chatId: ACTOR_WID,
    authorWid: ACTOR_WID,
    senderWid: ACTOR_WID,
    fromMe: false,
    timestamp: new Date('2026-08-14T10:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private',
    ...overrides
  };
}
