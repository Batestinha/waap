import { resolveFlowStepInputForEngine } from '../packages/plugin-sdk/src/flow-input';
import { FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  CHAT_ARCHIVE_FLOW_TYPE,
  CHAT_ARCHIVE_OTHER_SCOPE_ID
} from '../src/adminBot/commands/chatArchiveFlow';
import { parseArchiveSearchArguments, registerChatArchiveCommands } from '../src/adminBot/commands/chatArchiveCommands';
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
  it('parses raw group delimiters without losing spaces, accents, quotes or apostrophes', () => {
    expect(parseArchiveSearchArguments('--search --Praia d’Água-- sexta às 15h')).toEqual({ groupName: 'Praia d’Água', query: 'sexta às 15h' });
    expect(parseArchiveSearchArguments("--search --John's group-- isn't ready")).toEqual({ groupName: "John's group", query: "isn't ready" });
    expect(parseArchiveSearchArguments('--search literal  two spaces')).toEqual({ query: 'literal  two spaces' });
    for (const invalid of ['--search', '--search --Group--', '--search --Group query', '--search ---- query', '--searchx query']) {
      expect(parseArchiveSearchArguments(invalid)).toBeNull();
    }
  });

  it('starts a PM search over readable chats without repeating scope, chat, action or query prompts', async () => {
    const harness = createHarness({ chats: [archiveChat('launch@g.us', 'Launch', 100), archiveChat('ops@g.us', 'Ops', 40)],
      hitCounts: [{ chatId: 'launch@g.us', count: 2 }, { chatId: 'ops@g.us', count: 1 }, { chatId: 'secret@g.us', count: 4 }] });
    await route(registeredRouter(harness.services), new MockTransportAdapter(), '/chatarchive --search meeting');
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    expect(start.startStepId).toBe('matches');
    expect(start.initialData.query).toMatchObject({ query: 'meeting', matches: [{ chatId: 'launch@g.us', count: 2 }, { chatId: 'ops@g.us', count: 1 }] });
    expect(harness.archive.messageCountsByChat).toHaveBeenCalledWith(expect.objectContaining({ chatIds: ['launch@g.us', 'ops@g.us'] }));
  });

  it('confines group search to the invoking group scope and keeps results private', async () => {
    const harness = createHarness({ chats: [archiveChat('launch@g.us', 'Launch', 100), archiveChat('ops@g.us', 'Ops', 40)],
      scopes: [{ scopeId: 'launch', scopeName: 'Launch', chatIds: ['launch@g.us'] }, { scopeId: 'ops', scopeName: 'Ops', chatIds: ['ops@g.us'] }],
      hitCounts: [{ chatId: 'launch@g.us', count: 2 }, { chatId: 'ops@g.us', count: 9 }] });
    await route(registeredRouter(harness.services), new MockTransportAdapter(), '/chatarchive --search meeting', { context: 'group', chatId: 'launch@g.us' });
    const start = flowStart(harness.flow.startPrivateContinuation.mock.calls[0]?.[0]);
    expect(start.initialData.query).toMatchObject({ matches: [{ chatId: 'launch@g.us', count: 2 }] });
    expect(harness.archive.messageCountsByChat).toHaveBeenCalledWith(expect.objectContaining({ chatIds: ['launch@g.us'] }));
    expect(harness.flow.startFlowForIdentity).not.toHaveBeenCalled();
  });

  it('limits unscoped group searches to that group and rejects names outside the scope', async () => {
    const harness = createHarness({ chats: [archiveChat('launch@g.us', 'Launch', 100), archiveChat('ops@g.us', 'Ops', 40)], scopes: [] });
    const router = registeredRouter(harness.services);
    await route(router, new MockTransportAdapter(), '/chatarchive --search meeting', { context: 'group', chatId: 'launch@g.us' });
    expect(harness.archive.messageCountsByChat).toHaveBeenCalledWith(expect.objectContaining({ chatIds: ['launch@g.us'] }));
    await expect(route(router, new MockTransportAdapter(), '/chatarchive --search --Ops-- meeting', { context: 'group', chatId: 'launch@g.us' }))
      .resolves.toMatchObject({ response: { text: expect.stringContaining('No readable archived group') } });
  });

  it('prefers exact group names and offers a single-group chooser for ambiguous partial names', async () => {
    const harness = createHarness({ chats: [archiveChat('launch@g.us', 'Launch', 100), archiveChat('ops@g.us', 'Launch Ops', 40)],
      hitCounts: [{ chatId: 'launch@g.us', count: 2 }, { chatId: 'ops@g.us', count: 1 }] });
    const router = registeredRouter(harness.services);
    await route(router, new MockTransportAdapter(), '/chatarchive --search --launch-- meeting');
    let start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    expect(start.startStepId).toBe('content');
    expect(harness.archive.messageCountsByChat).toHaveBeenLastCalledWith(expect.objectContaining({ chatIds: ['launch@g.us'] }));
    await route(router, new MockTransportAdapter(), '/chatarchive --search --laun-- meeting');
    start = flowStart(harness.flow.startFlowForIdentity.mock.calls[1]?.[0]);
    expect(start.startStepId).toBe('chats');
    const state = flowState('chats', start.initialData);
    expect(start.definition.steps.chats?.maxSelectionsForState?.(state)).toBe(1);
    expect(start.definition.steps.chats?.optionsForState?.(state).map(option => option.value)).toEqual(['launch@g.us', 'ops@g.us']);
    const chosen = await resolveFlowStepInputForEngine(start.definition, state, '2');
    expect(chosen.status).toBe('continue');
    expect(chosen.state.currentStepId).toBe('content');
    const prompt = start.definition.steps.content!.promptForState!(chosen.state);
    expect(prompt).toContain('Launch Ops — 1 hits');
    expect(prompt).not.toContain('Launch — 2 hits');
  });

  it('hides snippets for multiple matches and accepts a plain refinement in the previously chosen conversation', async () => {
    const harness = createHarness({ hitCounts: [{ chatId: 'launch@g.us', count: 4 }] });
    await route(registeredRouter(harness.services), new MockTransportAdapter(), '/chatarchive --search --Launch-- meeting');
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    let state = flowState('content', start.initialData);
    const prompt = start.definition.steps.content!.promptForState!(state);
    expect(prompt).toContain('more than one match');
    expect(prompt).toContain('reply here with a more detailed query');
    expect(prompt).not.toContain('2. Search snippet');
    harness.archive.messageCountsByChat.mockResolvedValue([{ chatId: 'launch@g.us', count: 1 }]);
    const refined = await resolveFlowStepInputForEngine(start.definition, state, 'meeting at the beach', message('meeting at the beach'));
    expect(refined.status).toBe('continue');
    state = refined.state;
    expect(state.currentStepId).toBe('content');
    expect(state.data.content).toMatchObject({ chatIds: ['launch@g.us'], search: { query: 'meeting at the beach' } });
    expect(harness.archive.messageCountsByChat).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'meeting at the beach', chatIds: ['launch@g.us'] }));
    expect(start.definition.steps.content!.promptForState!(state)).toContain('2. Search snippet');
    // The durable checkpoint lets FlowEngine restore the initial query when Back is applied.
    expect(state.navigationStack).toEqual([{ stepId: 'content', priorValuePresent: false }]);
    const calls = harness.archive.messageCountsByChat.mock.calls.length;
    for (const control of ['/back', '/cancel', '/stop']) {
      const result = await resolveFlowStepInputForEngine(start.definition, state, control, message(control));
      expect(result.status).toBe(control === '/back' ? 'back' : 'cancelled');
    }
    expect(harness.archive.messageCountsByChat).toHaveBeenCalledTimes(calls);
    const accepted = await resolveFlowStepInputForEngine(start.definition, state, '2', message('2'));
    expect(accepted.state.currentStepId).toBe('format');
    expect(accepted.state.data.content).toMatchObject({ content: 'snippet', search: { query: 'meeting at the beach' } });
    expect(accepted.state.navigationStack?.at(-1)?.priorValue).toEqual(state.data.content);
  });

  it('keeps the chosen query on no matches or revoked access and does not search other groups', async () => {
    const harness = createHarness({ hitCounts: [{ chatId: 'launch@g.us', count: 3 }] });
    await route(registeredRouter(harness.services), new MockTransportAdapter(), '/chatarchive --search --Launch-- meeting');
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    const state = flowState('content', start.initialData);
    harness.archive.messageCountsByChat.mockResolvedValue([]);
    const result = await resolveFlowStepInputForEngine(start.definition, state, 'no match');
    expect(result.status).toBe('error');
    expect(result.state).toEqual(state);
    harness.services.access.readableChatsForActor.mockResolvedValue({ kind: 'some', chatIds: [] });
    harness.archive.messageCountsByChat.mockClear();
    expect((await resolveFlowStepInputForEngine(start.definition, state, 'revoked')).status).toBe('error');
    expect(harness.archive.messageCountsByChat).not.toHaveBeenCalled();
  });

  it('offers full only when a single-match snippet would be identical', async () => {
    const harness = createHarness({ hitCounts: [{ chatId: 'launch@g.us', count: 1 }] });
    harness.archive.searchSnippetSelection.mockResolvedValue({ matchCount: 1, coversFullConversation: true });
    await route(registeredRouter(harness.services), new MockTransportAdapter(), '/chatarchive --search --Launch-- meeting');
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    const prompt = start.definition.steps.content!.promptForState!(flowState('content', start.initialData));
    expect(prompt).toContain('would be identical');
    expect(prompt).not.toContain('2. Search snippet');
  });

  it('exports both content variants with distinct retry keys and preserves the search snapshot', async () => {
    const harness = createHarness({ hitCounts: [{ chatId: 'launch@g.us', count: 1 }] });
    await route(registeredRouter(harness.services), new MockTransportAdapter(), '/chatarchive --search --Launch-- meeting');
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    const content = await resolveFlowStepInputForEngine(start.definition, flowState('content', start.initialData), '3');
    const format = await resolveFlowStepInputForEngine(start.definition, content.state, '3');
    expect(format.status).toBe('complete');
    const snapshot = { ...completedSnapshot('both'), state: format.state };
    harness.flow.getSessionSnapshot.mockResolvedValue(snapshot);
    harness.exporter.exportChat.mockImplementation(async input => exportDocument((input as {format: 'pdf'|'html'}).format));
    const transport = new MockTransportAdapter();
    const send = vi.spyOn(transport, 'sendDocument');
    await harness.flow.completionHandler()(completionLock(), transport);
    expect(harness.exporter.exportChat).toHaveBeenCalledTimes(2);
    expect(harness.exporter.exportSearchSnippet).toHaveBeenCalledTimes(2);
    expect(harness.exporter.exportSearchSnippet).toHaveBeenCalledWith(expect.objectContaining({ query: 'meeting', snapshotAt: expect.any(Date) }));
    const keys = send.mock.calls.map(call => call[2]?.idempotencyKey);
    expect(new Set(keys).size).toBe(4);
    await harness.flow.completionHandler()(completionLock(), transport);
    expect(send.mock.calls.slice(4).map(call => call[2]?.idempotencyKey)).toEqual(keys);
  });

  it('asks for scope when a group belongs to several and filters the saved search to that choice', async () => {
    const harness = createHarness({ chats: [archiveChat('launch@g.us', 'Launch', 100), archiveChat('ops@g.us', 'Ops', 40)],
      scopes: [{ scopeId: 'one', scopeName: 'One', chatIds: ['launch@g.us'] }, { scopeId: 'two', scopeName: 'Two', chatIds: ['launch@g.us', 'ops@g.us'] }],
      hitCounts: [{ chatId: 'launch@g.us', count: 3 }, { chatId: 'ops@g.us', count: 1 }] });
    await route(registeredRouter(harness.services), new MockTransportAdapter(), '/chatarchive --search meeting', { context: 'group', chatId: 'launch@g.us' });
    const start = flowStart(harness.flow.startPrivateContinuation.mock.calls[0]?.[0]);
    expect(start.startStepId).toBe('scope');
    const selected = await resolveFlowStepInputForEngine(start.definition, flowState('scope', start.initialData), '2');
    expect(selected.state.currentStepId).toBe('matches');
    expect(start.definition.steps.matches!.optionsForState!(selected.state).map(option => option.value))
      .toEqual(['core.chatarchive.match.all', 'launch@g.us']);
  });

  it('deduplicates a snippet that becomes identical to the full archive before delivery', async () => {
    const harness = createHarness({ hitCounts: [{ chatId: 'launch@g.us', count: 1 }] });
    await route(registeredRouter(harness.services), new MockTransportAdapter(), '/chatarchive --search --Launch-- meeting');
    const start = flowStart(harness.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    const content = await resolveFlowStepInputForEngine(start.definition, flowState('content', start.initialData), '3');
    const format = await resolveFlowStepInputForEngine(start.definition, content.state, '1');
    harness.flow.getSessionSnapshot.mockResolvedValue({ ...completedSnapshot('pdf'), state: format.state });
    harness.exporter.exportSearchSnippet.mockResolvedValue(exportDocument('pdf'));
    const transport = new MockTransportAdapter();
    const send = vi.spyOn(transport, 'sendDocument');
    await harness.flow.completionHandler()(completionLock(), transport);
    expect(send).toHaveBeenCalledOnce();
    expect(transport.sentMessages.at(-1)).toMatchObject({ payload: { text: 'I sent the archive in the requested formats (PDF).' } });
  });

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

  it('registers one guided /chatarchive route and removes the legacy search command', async () => {
    const harness = createHarness();
    const router = registeredRouter(harness.services);

    expect(router.listCommands().map(({ namespace, subcommand }) => ({ namespace, subcommand })))
      .toEqual([{ namespace: 'chatarchive', subcommand: '*' }]);
    await expect(route(router, new MockTransportAdapter(), '/chatarchive search roadmap'))
      .resolves.toMatchObject({
        handled: true,
        response: { kind: 'text', text: 'Usage: /chatarchive [--search [--<groupname>--] <query>]' }
      });
    expect(harness.archive.messageCountsByChat).not.toHaveBeenCalled();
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
    expect(harness.archive.messageCountsByChat).not.toHaveBeenCalled();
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

    expect(harness.archive.messageCountsByChat).toHaveBeenCalledWith({
      query: 'incident report',
      chatIds: ['launch@g.us', 'ops@g.us'],
      snapshotAt: expect.any(Date)
    });
    expect(resolution).toEqual({
      status: 'use-value',
      value: {
        query: 'incident report',
        snapshotAt: expect.any(String),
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
      reply: 'No archived messages matched that search. Send another query here, or use /back or /cancel.'
    });
  });

  it('offers delivery preferences for actual memberships with empty archives and rechecks picker selections', async () => {
    const h = createHarness({ chats: [] });
    const scopes = [{ id: 'scope-a', name: 'Alpha' }, { id: 'scope-b', name: 'Beta' }];
    const options = { memberScopes: vi.fn(async () => scopes), preference: vi.fn(async (_scope: string, _id: string, value?: boolean) => value ?? true),
      canSend: vi.fn(async () => false), send: vi.fn(async () => false), webChats: vi.fn(async () => ({})), webLink: vi.fn(async () => undefined) };
    const router = registeredRouter({ ...h.services, options });
    const transport = new MockTransportAdapter();
    const choose = await route(router, transport, '/chatarchive delivery off');
    expect(choose.privateManagedTargetSelection?.choices.map(c => c.id)).toEqual(['scope-a', 'scope-b']);
    expect(options.preference).not.toHaveBeenCalled();
    scopes.pop();
    const saved = await route(router, transport, '/chatarchive delivery off');
    expect(saved.response).toMatchObject({ kind: 'text', chatId: ACTOR_WID, disablePrivateDeliveryFallback: true });
    expect(options.preference).toHaveBeenCalledWith('scope-a', expect.any(String), false);
    scopes.pop();
    const none = await route(router, transport, '/chatarchive delivery');
    expect(none.privateManagedTargetSelection).toBeUndefined();
    expect(options.preference).toHaveBeenCalledTimes(1);
  });

  it('offers scoped web and Courier actions and uses the same privileged action after confirming a recipient', async () => {
    const h = createHarness();
    const options = { memberScopes: vi.fn(async () => [{ id: 'community', name: 'Main', sourceScopeIds: ['scope-main'] }]), preference: vi.fn(async () => true),
      canSend: vi.fn(async () => true), send: vi.fn(async () => true), webChats: vi.fn(async () => ({ 'scope-main': ['launch@g.us'] })),
      webLink: vi.fn(async () => 'https://archive.example/chat') };
    const router = registeredRouter({ ...h.services, options });
    const transport = new MockTransportAdapter();
    await route(router, transport, '/chatarchive');
    const start = flowStart(h.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    const state = flowState('action', { ...start.initialData, scope: ['scope-main'], chats: ['launch@g.us'] });
    expect(start.definition.steps.action!.optionsForState!(state).map(o => o.value)).toEqual(['download', 'search', 'web', 'delivery', 'send']);
    const recipient = await resolveFlowStepInputForEngine(start.definition, flowState('recipient', { ...state.data, action: ['send'] }), '+351900000001');
    expect(recipient.state.currentStepId).toBe('send-confirm');
    const confirm = await resolveFlowStepInputForEngine(start.definition, recipient.state, '1');
    expect(confirm.status).toBe('complete');
    h.flow.getSessionSnapshot.mockResolvedValue({ ...completedSnapshot('pdf'), state: confirm.state });
    await h.flow.completionHandler()({ ...completionLock(), purpose: 'flow.' + CHAT_ARCHIVE_FLOW_TYPE + '.send-confirm' }, transport);
    expect(options.send).toHaveBeenCalledWith('scope-main', 'launch@g.us', '351900000001@c.us', 'flow-1');
    expect(h.exporter.exportChat).not.toHaveBeenCalled();
  });

  it('lets the private format choice confirm delivery of a PDF and link for a unique group', async () => {
    const h = createHarness();
    const options = {
      memberScopes: vi.fn(async () => []), preference: vi.fn(async () => true),
      canSend: vi.fn(async () => false), canGet: vi.fn(async () => true), send: vi.fn(async () => false),
      webChats: vi.fn(async () => ({ 'scope-main': ['launch@g.us'] })),
      webLink: vi.fn(async () => 'https://archive.example/chat')
    };
    const transport = new MockTransportAdapter();
    await route(registeredRouter({ ...h.services, options }), transport, '/chatarchive --get');
    const start = flowStart(h.flow.startFlowForIdentity.mock.calls[0]?.[0]);
    expect(start.startStepId).toBe('format');
    const state = flowState('format', start.initialData);
    expect(start.definition.steps.format!.promptForState!(state)).toMatch(/send you privately for the history of “Launch Group”/);
    const chosen = await resolveFlowStepInputForEngine(start.definition, state, '1, 3');
    expect(chosen.status).toBe('complete');
    expect(transport.sentMessages).toHaveLength(0);
    h.flow.getSessionSnapshot.mockResolvedValue({ ...completedSnapshot('pdf'), state: chosen.state });
    await h.flow.completionHandler()({ ...completionLock(), purpose: `flow.${CHAT_ARCHIVE_FLOW_TYPE}.format` }, transport);
    expect(transport.sentMessages.map(message => message.kind)).toEqual(['document', 'text', 'text']);
    expect(options.webLink).toHaveBeenCalledWith('scope-main', 'launch@g.us', ACTOR_WID, expect.any(String), 'menu');
  });

  it('prepares a unique group from the group and sends a PDF and link only after a private yes', async () => {
    const h = createHarness();
    const options = {
      memberScopes: vi.fn(async () => []), preference: vi.fn(async () => true),
      canSend: vi.fn(async () => false), canGet: vi.fn(async () => true), send: vi.fn(async () => false),
      webChats: vi.fn(async () => ({ 'scope-main': ['launch@g.us'] })),
      webLink: vi.fn(async () => 'https://archive.example/chat')
    };
    const transport = new MockTransportAdapter();
    await route(registeredRouter({ ...h.services, options }), transport, '/chatarchive --get', { context: 'group', chatId: 'launch@g.us' });
    const start = flowStart(h.flow.startPrivateContinuation.mock.calls[0]?.[0]);
    expect(start.startStepId).toBe('format');
    const state = flowState('format', start.initialData);
    const prepared = await resolveFlowStepInputForEngine(start.definition, state, '1, 3');
    expect(prepared.state.currentStepId).toBe('delivery-confirm');
    expect(start.definition.steps['delivery-confirm']!.promptForState!(prepared.state))
      .toMatch(/the PDF and the Chatarchive link.*Launch.*private message/);
    expect(transport.sentMessages).toHaveLength(0);
    const approved = await resolveFlowStepInputForEngine(start.definition, prepared.state, 'sim');
    expect(approved.status).toBe('complete');
    h.flow.getSessionSnapshot.mockResolvedValue({ ...completedSnapshot('pdf'), state: approved.state });
    const lock = { ...completionLock(), purpose: `flow.${CHAT_ARCHIVE_FLOW_TYPE}.delivery-confirm` };
    await h.flow.completionHandler()(lock, transport);
    expect(transport.sentMessages.map(message => message.kind)).toEqual(['document', 'text', 'text']);
    expect(options.webLink).toHaveBeenCalledWith('scope-main', 'launch@g.us', ACTOR_WID, expect.any(String), 'menu');

    const receipts = Object.fromEntries(h.flow.recordCompletedFlowDelivery.mock.calls.map(([, , key, id]) => [key, id]));
    h.flow.getSessionSnapshot.mockResolvedValue({ ...completedSnapshot('pdf'), state: {
      ...approved.state, data: { ...approved.state.data, deliveryReceipts: receipts }
    } });
    const retry = new MockTransportAdapter();
    await h.flow.completionHandler()(lock, retry);
    expect(retry.sentMessages.map(message => message.kind)).toEqual(['text']);

    options.canGet.mockResolvedValue(false);
    await h.flow.completionHandler()(lock, new MockTransportAdapter());
    expect(h.exporter.exportChat).toHaveBeenCalledTimes(1);
    expect(options.webLink).toHaveBeenCalledTimes(1);
  });

  it('rechecks native reader access after preparation and before each document', async () => {
    const h = createHarness();
    registeredRouter(h.services);
    h.flow.getSessionSnapshot.mockResolvedValue(completedSnapshot('both'));
    h.services.access.readableChatsForActor.mockResolvedValueOnce({ kind: 'some', chatIds: ['launch@g.us'] }).mockResolvedValue({ kind: 'some', chatIds: [] });
    const transport = new MockTransportAdapter();
    await h.flow.completionHandler()(completionLock(), transport);
    expect(transport.sentMessages.filter(sent => sent.kind === 'document')).toHaveLength(1);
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

function registeredRouter(services: ReturnType<typeof createHarness>['services'] & Pick<import('../src/adminBot/commands/chatArchiveCommands').ChatArchiveCommandServices, 'options'>): CommandRouter {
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
    messageCountsByChat: vi.fn(async (_input: unknown) => input.hitCounts ?? []),
    searchSnippetSelection: vi.fn(async (_input: unknown) => ({ matchCount: 1, coversFullConversation: false }))
  };
  const exporter = {
    exportChat: vi.fn<(input: unknown) => Promise<ChatArchiveExportDocument>>(async () => exportDocument('pdf')),
    exportSearchSnippet: vi.fn<(input: unknown) => Promise<ChatArchiveExportDocument>>(async (input) => ({ ...exportDocument((input as {format: 'pdf'|'html'}).format), filename: `launch-archive-snippet.${(input as {format: string}).format}` }))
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
  const recordCompletedFlowDelivery = vi.fn(async (_sessionId: string, _flowType: string, _key: string, _messageId: string) => {});
  const engine = {
    register,
    registerPromptHandler,
    startFlowForIdentity,
    startPrivateContinuation,
    getLockedPromptLock,
    getSessionSnapshot,
    recordCompletedFlowDelivery,
    acknowledgePromptLock
  } as unknown as FlowEngine;
  return {
    engine,
    startFlowForIdentity,
    startPrivateContinuation,
    getSessionSnapshot,
    recordCompletedFlowDelivery,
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
  startStepId?: string;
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
