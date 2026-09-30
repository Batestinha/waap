import { FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  CHAT_ARCHIVE_FLOW_TYPE,
  CHAT_ARCHIVE_OTHER_SCOPE_ID
} from '../src/adminBot/commands/chatArchiveFlow';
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
  ChatArchiveExportDocument
} from '../src/platform/chatArchive';
import { testMessageActor } from './identityAddressTestDouble';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';

const ACTOR_WID = '351900000001@c.us';

describe('chat archive commands', () => {
  it('queues a private notice for valid empty invocations and keeps the legacy empty result', async () => {
    const harness = createHarness({ chats: [] });
    const sendForInvocation = vi.fn(async () => undefined);
    const router = registeredRouter({ ...harness.services, notice: { sendForInvocation } } as never);
    await expect(route(router, new MockTransportAdapter(), '/chatarchive')).resolves.toMatchObject({
      response: { kind: 'text', text: 'No archived chats are available to you.' }
    });
    expect(sendForInvocation).toHaveBeenCalledOnce();
    await route(router, new MockTransportAdapter(), '/chatarchive invalid');
    expect(sendForInvocation).toHaveBeenCalledOnce();
  });

  it('continues the private archive flow when the independent notice fails', async () => {
    const harness = createHarness();
    const router = registeredRouter({ ...harness.services, notice: { sendForInvocation: async () => { throw new Error('unavailable'); } } } as never);
    await route(router, new MockTransportAdapter(), '/chatarchive');
    expect(harness.flow.startFlowForIdentity).toHaveBeenCalledOnce();
  });

  it('registers one argument-free /chatarchive route and removes the legacy search command', async () => {
    const harness = createHarness();
    const router = registeredRouter(harness.services);

    expect(router.listCommands().map(({ namespace, subcommand }) => ({ namespace, subcommand })))
      .toEqual([{ namespace: 'chatarchive', subcommand: '*' }]);
    await expect(route(router, new MockTransportAdapter(), '/chatarchive search roadmap'))
      .resolves.toMatchObject({
        handled: true,
        response: { kind: 'text', text: 'Usage: /chatarchive' }
      });
    expect(harness.archive.searchHitCounts).not.toHaveBeenCalled();
    expect(harness.flow.startFlowForIdentity).not.toHaveBeenCalled();
  });

  it('offers caller-relative scope and chat All options as exclusive multi-select menus', async () => {
    const chats = [
      archiveChat('launch@g.us', 'Launch Group', 12),
      archiveChat('ops@g.us', 'Operations', 7)
    ];
    const harness = createHarness({
      chats,
      scopes: [
        { scopeId: 'scope-main', scopeName: 'Main', chatIds: ['launch@g.us'] },
        { scopeId: 'scope-ops', scopeName: 'Operations', chatIds: ['ops@g.us'] }
      ]
    });
    const router = registeredRouter(harness.services);

    await route(router, new MockTransportAdapter(), '/chatarchive');

    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    expect(start).toMatchObject({
      actorIdentityId: `identity:${ACTOR_WID}`,
      externalIdempotencyKey: `chatarchive:identity:${ACTOR_WID}:msg-1`,
      origin: { chatId: ACTOR_WID, context: 'private' }
    });
    const scopeState = flowState('scope', start.initialData);
    expect(start.definition.steps.scope?.optionsForState?.(scopeState)).toEqual([
      { label: 'All available to you', value: 'core.chatarchive.scope.all', exclusive: true },
      { label: 'Main', value: 'scope-main' },
      { label: 'Operations', value: 'scope-ops' }
    ]);
    expect(start.definition.steps.scope?.maxSelectionsForState?.(scopeState)).toBe(2);

    const allScopeState = flowState('chats', {
      ...start.initialData,
      scope: ['core.chatarchive.scope.all']
    });
    expect(start.definition.steps.chats?.optionsForState?.(allScopeState)).toEqual([
      { label: 'All available to you', value: 'core.chatarchive.chat.all', exclusive: true },
      { label: 'Launch Group — 12 archived messages', value: 'launch@g.us' },
      { label: 'Operations — 7 archived messages', value: 'ops@g.us' }
    ]);
    expect(start.definition.steps.chats?.maxSelectionsForState?.(allScopeState)).toBe(2);
    expect(harness.archive.searchHitCounts).not.toHaveBeenCalled();
  });

  it('includes unscoped conversations in caller-relative All', async () => {
    const chats = [
      archiveChat('managed@g.us', 'Managed', 4),
      archiveChat('private@c.us', 'Private chat', 3, 'private')
    ];
    const harness = createHarness({
      chats,
      scopes: [{ scopeId: 'scope-main', scopeName: 'Main', chatIds: ['managed@g.us'] }]
    });
    const router = registeredRouter(harness.services);
    await route(router, new MockTransportAdapter(), '/chatarchive');

    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    const state = flowState('scope', start.initialData);
    expect(start.definition.steps.scope?.optionsForState?.(state)).toEqual([
      { label: 'All available to you', value: 'core.chatarchive.scope.all', exclusive: true },
      { label: 'Main', value: 'scope-main' },
      { label: 'Other conversations', value: CHAT_ARCHIVE_OTHER_SCOPE_ID }
    ]);
    expect(start.definition.steps.chats?.optionsForState?.(flowState('chats', {
      ...start.initialData,
      scope: ['core.chatarchive.scope.all']
    })).map((option) => option.value)).toEqual([
      'core.chatarchive.chat.all',
      'managed@g.us',
      'private@c.us'
    ]);
  });

  it('acknowledges a group invocation and runs the entire flow privately', async () => {
    const harness = createHarness();
    const router = registeredRouter(harness.services);

    await expect(route(router, new MockTransportAdapter(), '/chatarchive', {
      chatId: 'launch@g.us',
      context: 'group'
    })).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'I sent you a private message to browse the chats available to you.'
      }
    });
    expect(harness.flow.startPrivateContinuation).toHaveBeenCalledWith(expect.objectContaining({
      recipientWid: ACTOR_WID,
      originMessage: expect.objectContaining({ chatId: 'launch@g.us', context: 'group' })
    }));
    expect(harness.flow.startFlowForIdentity).not.toHaveBeenCalled();
  });

  it('searches only selected chats after the query and offers exact per-chat hit counts', async () => {
    const chats = [
      archiveChat('launch@g.us', 'Launch Group', 12),
      archiveChat('ops@g.us', 'Operations', 7)
    ];
    const harness = createHarness({
      chats,
      hitCounts: [
        { chatId: 'launch@g.us', count: 11 },
        { chatId: 'ops@g.us', count: 2 }
      ]
    });
    const router = registeredRouter(harness.services);
    await route(router, new MockTransportAdapter(), '/chatarchive');
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    const state = flowState('query', {
      ...start.initialData,
      scope: ['scope-main'],
      chats: ['launch@g.us', 'ops@g.us'],
      action: ['search']
    });

    const resolution = await start.definition.steps.query?.resolveInputAsync?.({
      definition: start.definition,
      state,
      step: start.definition.steps.query!,
      input: 'incident report',
      message: message('incident report')
    });

    expect(harness.archive.searchHitCounts).toHaveBeenCalledWith({
      query: 'incident report',
      chatIds: ['launch@g.us', 'ops@g.us']
    });
    expect(resolution).toEqual({
      status: 'use-value',
      value: {
        query: 'incident report',
        matches: [
          { chatId: 'launch@g.us', count: 11 },
          { chatId: 'ops@g.us', count: 2 }
        ]
      }
    });
    const matchState = flowState('matches', {
      ...state.data,
      query: resolution?.status === 'use-value' ? resolution.value : undefined
    });
    expect(start.definition.steps.matches?.optionsForState?.(matchState)).toEqual([
      { label: 'All available to you', value: 'core.chatarchive.match.all', exclusive: true },
      { label: 'Launch Group — 11 hits', value: 'launch@g.us' },
      { label: 'Operations — 2 hits', value: 'ops@g.us' }
    ]);
    expect(start.definition.steps.matches?.maxSelectionsForState?.(matchState)).toBe(2);
  });

  it('keeps the query step active when no selected chat matches', async () => {
    const harness = createHarness({ hitCounts: [] });
    const router = registeredRouter(harness.services);
    await route(router, new MockTransportAdapter(), '/chatarchive');
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    const state = flowState('query', {
      ...start.initialData,
      scope: ['scope-main'],
      chats: ['core.chatarchive.chat.all'],
      action: ['search']
    });

    await expect(start.definition.steps.query?.resolveInputAsync?.({
      definition: start.definition,
      state,
      step: start.definition.steps.query!,
      input: 'missing',
      message: message('missing')
    })).resolves.toEqual({
      status: 'error',
      reply: 'No archived messages matched that search.'
    });
  });

  it('sends PDF and HTML sequentially for every selected chat', async () => {
    const harness = createHarness();
    registeredRouter(harness.services);
    harness.flow.getSessionSnapshot.mockResolvedValue(completedSnapshot('both'));
    harness.exporter.exportChat.mockImplementation(async (input: unknown) => {
      const format = (input as { format: 'pdf' | 'html' }).format;
      return exportDocument(format);
    });
    const transport = new MockTransportAdapter();

    await expect(harness.flow.completionHandler()(completionLock(), transport)).resolves.toBe(true);

    expect(harness.exporter.exportChat.mock.calls.map(([input]) => (input as { format: string }).format))
      .toEqual(['pdf', 'html']);
    expect(harness.exporter.exportChat).toHaveBeenNthCalledWith(1, expect.objectContaining({
      chatId: 'launch@g.us',
      format: 'pdf',
      fullTranscript: true
    }));
    expect(transport.sentMessages.map((sent) => sent.kind)).toEqual(['document', 'document', 'text']);
    expect(transport.sentMessages.at(-1)).toMatchObject({
      payload: { text: 'Sent 2 BOTH archive file(s).' }
    });
    expect(harness.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-main',
      targetJson: { chatIds: ['launch@g.us'], format: 'both' }
    }));
  });

  it('continues later exports after one selected format fails', async () => {
    const harness = createHarness();
    registeredRouter(harness.services);
    harness.flow.getSessionSnapshot.mockResolvedValue(completedSnapshot('both'));
    harness.exporter.exportChat
      .mockRejectedValueOnce(new Error('pdf failed'))
      .mockResolvedValueOnce(exportDocument('html'));
    const transport = new MockTransportAdapter();

    await harness.flow.completionHandler()(completionLock(), transport);

    expect(harness.exporter.exportChat).toHaveBeenCalledTimes(2);
    expect(transport.sentMessages).toMatchObject([
      { kind: 'document' },
      { kind: 'text', payload: { text: 'Sent 1; 1 failed: Launch Group (PDF).' } }
    ]);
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
  hitCounts?: Array<{ chatId: string; count: number }>;
} = {}) {
  const chats = input.chats ?? [archiveChat('launch@g.us', 'Launch Group', 12)];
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
    searchHitCounts: vi.fn(async () => input.hitCounts ?? [])
  };
  const exporter = {
    exportChat: vi.fn<(input: unknown) => Promise<ChatArchiveExportDocument>>(async () => exportDocument('pdf'))
  };
  const runtimeConfig = { chatArchivePolicy: vi.fn(async () => ({ communityMemberAccess: true })) };
  const audit = { record: vi.fn(async () => undefined) };
  return {
    flow,
    archive,
    exporter,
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
  const registerPromptHandler = vi.fn((_purpose: string, handler: FlowPromptLockHandler) => {
    completion = handler;
  });
  const startFlowForIdentity = vi.fn(async (_input: unknown) => ({}));
  const startPrivateContinuation = vi.fn(async (_input: unknown) => ({}));
  const getLockedPromptLock = vi.fn(async () => completionLock());
  const getSessionSnapshot = vi.fn<() => Promise<FlowSessionSnapshot | undefined>>(async () => undefined);
  const acknowledgePromptLock = vi.fn(async () => true);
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
    startFlowForIdentity,
    startPrivateContinuation,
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
  initialData: Record<string, unknown>;
  actorIdentityId?: string | undefined;
  externalIdempotencyKey?: string | undefined;
  origin?: { chatId: string; context: 'private' | 'group' } | undefined;
}
function flowStart(value: unknown): CapturedFlowStart {
  return value as CapturedFlowStart;
}
function flowState(currentStepId: string, data: Record<string, unknown>): FlowState {
  return { currentStepId, history: [], data };
}

function completedSnapshot(format: 'pdf' | 'html' | 'both'): FlowSessionSnapshot {
  return {
    id: 'flow-1',
    flowType: CHAT_ARCHIVE_FLOW_TYPE,
    status: FlowSessionStatus.COMPLETED,
    chatId: ACTOR_WID,
    conversationChatId: ACTOR_WID,
    identityId: 'identity-member',
    scopeId: 'scope-main',
    expiresAt: new Date('2026-08-14T12:00:00.000Z'),
    state: flowState('format', {
      pending: pendingData(),
      scope: ['scope-main'],
      chats: ['core.chatarchive.chat.all'],
      action: ['download'],
      format: [format]
    })
  };
}

function pendingData() {
  return {
    version: 2,
    actorWid: ACTOR_WID,
    candidates: [{ chatId: 'launch@g.us', title: 'Launch Group', label: 'Launch Group — 12 archived messages' }],
    scopeChoices: [{ scopeId: 'scope-main', label: 'Main', chatIds: ['launch@g.us'] }],
    copy: {
      scopePrompt: 'Choose scope.',
      chatsPrompt: 'Choose chats.',
      actionPrompt: 'Choose action.',
      downloadLabel: 'Download',
      searchLabel: 'Search',
      queryPrompt: 'Query?',
      matchesPrompt: 'Choose matches.',
      matchOption: '{label} — {count} hits',
      formatPrompt: 'Choose format.',
      htmlLabel: 'HTML',
      pdfLabel: 'PDF',
      bothLabel: 'PDF and HTML',
      allLabel: 'All available to you',
      noMatches: 'No matches.',
      invalidSelection: 'Invalid selection.',
      sent: 'Sent {count} {format} archive file(s).',
      partial: 'Sent {sent}; {failed} failed: {archives}.',
      failed: 'Failed: {archives}.'
    }
  };
}

function completionLock(): FlowPromptLock {
  return {
    flowPromptId: 'prompt-1',
    purpose: `flow.${CHAT_ARCHIVE_FLOW_TYPE}.format`,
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
  archivedMessageCount: number,
  context: 'private' | 'group' = 'group'
): ChatArchiveChatSummary {
  return { chatId, chatDisplayName, context, archivedMessageCount, retired: false };
}
function exportDocument(format: 'pdf' | 'html'): ChatArchiveExportDocument {
  return {
    filename: `launch-archive.${format}`,
    mimeType: format === 'pdf' ? 'application/pdf' : 'text/html; charset=utf-8',
    buffer: Buffer.from(`${format}-archive`),
    messageCount: 12,
    chatTitle: 'Launch Group',
    format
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
