import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { PollSelectionRule } from '@prisma/client';
import {
  HelpNavigationPrompt,
  HELP_NAVIGATION_PROMPT_PURPOSE
} from '../src/adminBot/router/helpNavigationPrompt';
import type { FlowEngine, FlowPromptLock } from '../src/adminBot/flows/flowEngine';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { IdentityAddressTestDouble, testMessageActor } from './identityAddressTestDouble';

const identityAddresses = new IdentityAddressTestDouble([{
  wid: 'owner@c.us',
  aliases: ['owner@c.us', 'owner@lid'],
  deliveryChatId: 'owner@c.us'
}]);
const resolveStableIdentityById = (identityId: string) => identityAddresses.resolveStableIdentityById(identityId);

describe('HelpNavigationPrompt', () => {
  it('resumes a private subscription choice after reloading the prompt handler', async () => {
    const fixture = flowEngineStub();
    const execute = vi.fn();
    const first = new HelpNavigationPrompt(fixture.engine, vi.fn(), 'runtime-1', resolveStableIdentityById);
    const choice = 'example.garden.news on';
    await first.start({ ...menu(), namespace: 'subscriptions', privateManagedTargetId: 'garden',
      page: { question: 'News', choices: [{ query: choice, label: 'On' }] } });
    const prompt = fixture.promptChoice.mock.calls[0]![0];
    new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);
    const lock: FlowPromptLock = { flowPromptId: 'help-prompt-1', purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: prompt.subjectType, subjectId: prompt.subjectId, voterIdentityId: 'identity:owner@c.us', voterWid: 'owner@c.us',
      selectedOptions: [{ id: choice, label: 'On', number: 1 }], selectionRule: PollSelectionRule.SINGLE };
    fixture.persistLock(lock);
    await fixture.promptHandler?.(lock, new MockTransportAdapter());
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ privateManagedTargetId: 'garden',
      command: expect.objectContaining({ rawBody: '/subscriptions ' + choice }) }));
  });

  it('persists scoped navigation and resumes the selected deterministic help query through a reloaded handler', async () => {
    const fixture = flowEngineStub();
    const firstExecute = vi.fn();
    const first = new HelpNavigationPrompt(fixture.engine, firstExecute, 'runtime-1', resolveStableIdentityById);

    await first.start({
      message: message('/help'),
      actor: actor(),
      page: {
        question: 'Help\nFeatures available here:',
        choices: [
          { label: 'Assistant — Ask questions.', query: 'assistant' },
          { label: 'Community events — Plan events.', query: 'events' }
        ]
      },
      t: translate,
      privateManagedTargetId: 'scope-topo:topo@g.us'
    });

    expect(fixture.listActiveStandalonePrompts).toHaveBeenCalledWith({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: expect.any(String),
      identityId: 'identity:owner@c.us'
    });
    const prompt = fixture.promptChoice.mock.calls[0]?.[0];
    expect(prompt).toMatchObject({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: expect.stringContaining('runtime-bound:v1:'),
      question: 'Help\nFeatures available here:',
      options: [
        { id: 'assistant', label: 'Assistant — Ask questions.' },
        { id: 'events', label: 'Community events — Plan events.' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      combineTextEntries: true,
      announceLock: false,
      scheduleReconciliation: false
    });
    expect(prompt).not.toHaveProperty('flowSessionId');

    const execute = vi.fn().mockResolvedValue(undefined);
    new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);
    const lock: FlowPromptLock = {
      flowPromptId: 'help-prompt-1',
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: prompt?.subjectType,
      subjectId: prompt?.subjectId,
      voterIdentityId: 'identity:owner@c.us',
      voterWid: 'owner@c.us',
      selectedOptions: [{
        id: 'assistant',
        label: 'Assistant — Ask questions.',
        number: 1,
        suppressLockNotice: true
      }],
      selectionRule: PollSelectionRule.SINGLE
    };
    fixture.persistLock(lock);
    await fixture.promptHandler?.(lock, new MockTransportAdapter());

    expect(execute).toHaveBeenCalledWith({
      message: expect.objectContaining({
        id: 'help-navigation:help-prompt-1',
        chatId: 'owner@c.us',
        context: 'private',
        body: '/help assistant'
      }),
      actor: actor(),
      command: expect.objectContaining({
        namespace: 'help',
        args: [],
        subcommand: 'assistant',
        rawBody: '/help assistant'
      }),
      privateManagedTargetId: 'scope-topo:topo@g.us'
    });
    expect(fixture.acknowledgePromptLock).toHaveBeenCalledWith('help-prompt-1');
    expect(firstExecute).not.toHaveBeenCalled();
  });

  it('preserves the original group surface while delivering navigation privately', async () => {
    const fixture = flowEngineStub();
    const execute = vi.fn().mockResolvedValue(undefined);
    const navigation = new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);

    await navigation.start({
      message: message('/help doas', {
        chatId: 'topo@g.us',
        context: 'group'
      }),
      actor: actor(),
      page: {
        question: 'Do As\nChoose a category:',
        choices: [
          { label: 'Members', query: 'doas members' },
          { label: 'Messages', query: 'doas messages' }
        ]
      },
      t: translate
    });

    const prompt = fixture.promptChoice.mock.calls[0]?.[0];
    expect(prompt).toMatchObject({
      recipientWids: ['owner@c.us'],
      presentation: 'text'
    });
    expect(prompt).not.toHaveProperty('privateDeliveryFallback');

    const lock: FlowPromptLock = {
      flowPromptId: 'help-prompt-2',
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: prompt?.subjectType,
      subjectId: prompt?.subjectId,
      voterIdentityId: 'identity:owner@c.us',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'doas members', label: 'Members', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    };
    fixture.persistLock(lock);
    await fixture.promptHandler?.(lock, new MockTransportAdapter());

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.objectContaining({
        chatId: 'topo@g.us',
        context: 'group',
        body: '/help doas members'
      })
    }));
  });

  it('offers a large private menu as one numbered text prompt', async () => {
    const fixture = flowEngineStub();
    const navigation = new HelpNavigationPrompt(fixture.engine, vi.fn(), 'runtime-1', resolveStableIdentityById);
    const choices = Array.from({ length: 13 }, (_, i) => ({
      label: `Feature ${i + 1}`, description: 'Read more here.', query: `--feature feature${i + 1}`
    }));
    await navigation.start({ message: message('/help'), actor: actor(), page: { question: 'Help', choices }, t: translate });
    const prompt = fixture.promptChoice.mock.calls[0]?.[0];
    expect(prompt).toMatchObject({ presentation: 'text', combineTextEntries: true });
    expect(prompt?.options).toHaveLength(13);
    expect(prompt?.options[9]).toEqual({
      id: '--feature feature10', label: 'Feature 10', description: 'Read more here.'
    });
  });

  it('falls back from a failed private poll to a registered text prompt', async () => {
    const fixture = flowEngineStub();
    fixture.promptChoice
      .mockRejectedValueOnce(new Error('poll unavailable'))
      .mockResolvedValueOnce({
        flowPromptId: 'help-text-prompt',
        messageIds: ['help-text-message'],
        hasPollMessages: false,
        deliveryCompletedNow: true
      });
    const navigation = new HelpNavigationPrompt(fixture.engine, vi.fn(), 'runtime-1', resolveStableIdentityById);

    await navigation.start({
      message: message('/help'),
      actor: actor(),
      page: {
        question: 'Help\nFeatures available here:',
        choices: [
          { label: 'Assistant', query: 'assistant' },
          { label: 'Events', query: 'events' }
        ]
      },
      t: translate
    });

    expect(fixture.cancelPromptBySubject).toHaveBeenCalledTimes(1);
    expect(fixture.promptChoice).toHaveBeenCalledTimes(2);
    expect(fixture.promptChoice.mock.calls[1]?.[0]).toMatchObject({
      presentation: 'text',
      combineTextEntries: true,
      scheduleReconciliation: false
    });
  });

  it('recovers only this runtime subject type and dispatches read-back locks', async () => {
    const fixture = flowEngineStub();
    fixture.listOpenPromptIds.mockResolvedValue(['unreadable-help', 'open-help-1']);
    fixture.reconcilePrompt
      .mockRejectedValueOnce(new Error('poll unavailable'))
      .mockResolvedValueOnce([{
        handled: true,
        locked: true,
        lock: {
          flowPromptId: 'open-help-1',
          purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
          voterIdentityId: 'identity:owner@c.us',
          voterWid: 'owner@c.us',
          selectedOptions: [{ id: 'assistant', label: 'Assistant', number: 1 }],
          selectionRule: PollSelectionRule.SINGLE
        }
      }]);
    const navigation = new HelpNavigationPrompt(fixture.engine, vi.fn(), 'runtime-1', resolveStableIdentityById);

    await expect(navigation.recoverPending()).resolves.toBe(1);

    expect(fixture.listLockedPromptLocks).toHaveBeenCalledWith({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: expect.stringContaining('runtime-bound:v1:')
    });
    expect(fixture.listOpenPromptIds).toHaveBeenCalledWith({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: expect.stringContaining('runtime-bound:v1:'),
      messageKind: 'poll'
    });
    expect(fixture.reconcilePrompt).toHaveBeenNthCalledWith(1, 'unreadable-help');
    expect(fixture.reconcilePrompt).toHaveBeenNthCalledWith(2, 'open-help-1');
    expect(fixture.dispatchPromptObservationResults).toHaveBeenCalledWith([
      expect.objectContaining({ handled: true, locked: true })
    ]);
  });

  it('retries a persisted locked selection after dispatch failed before acknowledgement', async () => {
    const fixture = flowEngineStub();
    const execute = vi.fn()
      .mockRejectedValueOnce(new Error('runtime stopped'))
      .mockResolvedValueOnce(undefined);
    const navigation = new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);

    await navigation.start({
      message: message('/help'),
      actor: actor(),
      page: {
        question: 'Help\nFeatures available here:',
        choices: [
          { label: 'Assistant', query: 'assistant' },
          { label: 'Events', query: 'events' }
        ]
      },
      t: translate,
      privateManagedTargetId: 'scope-topo:topo@g.us'
    });
    const prompt = fixture.promptChoice.mock.calls[0]?.[0];
    const lock: FlowPromptLock = {
      flowPromptId: 'locked-help-1',
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: prompt?.subjectType,
      subjectId: prompt?.subjectId,
      voterIdentityId: 'identity:owner@c.us',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'assistant', label: 'Assistant', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    };
    fixture.persistLock(lock);

    await expect(fixture.promptHandler?.(lock, new MockTransportAdapter()))
      .rejects.toThrow('runtime stopped');
    expect(fixture.acknowledgePromptLock).not.toHaveBeenCalled();

    fixture.listLockedPromptLocks.mockResolvedValue([lock]);
    await expect(navigation.recoverPending()).resolves.toBe(1);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(fixture.acknowledgePromptLock).toHaveBeenCalledWith('locked-help-1');
  });

  it('ignores a stale locked snapshot after another dispatch acknowledged it', async () => {
    const fixture = flowEngineStub();
    const execute = vi.fn().mockResolvedValue(undefined);
    const navigation = new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);
    await navigation.start({
      message: message('/help'),
      actor: actor(),
      page: {
        question: 'Help',
        choices: [
          { label: 'Assistant', query: 'assistant' },
          { label: 'Events', query: 'events' }
        ]
      },
      t: translate
    });
    const prompt = fixture.promptChoice.mock.calls[0]?.[0];
    const lock: FlowPromptLock = {
      flowPromptId: 'locked-help-stale',
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: prompt?.subjectType,
      subjectId: prompt?.subjectId,
      voterIdentityId: 'identity:owner@c.us',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'assistant', label: 'Assistant', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    };
    fixture.persistLock(lock);

    await fixture.promptHandler?.(lock, new MockTransportAdapter());
    await fixture.promptHandler?.(lock, new MockTransportAdapter());

    expect(execute).toHaveBeenCalledTimes(1);
    expect(fixture.acknowledgePromptLock).toHaveBeenCalledTimes(1);
  });

  it('lets a fresh help request supersede an in-flight older continuation', async () => {
    const fixture = flowEngineStub();
    const entered = deferred<void>();
    const release = deferred<void>();
    let navigation!: HelpNavigationPrompt;
    const execute = vi.fn(async (input) => {
      entered.resolve();
      await release.promise;
      await navigation.start({
        message: input.message,
        actor: input.actor,
        page: {
          question: 'Stale page',
          choices: [
            { label: 'Stale A', query: 'stale-a' },
            { label: 'Stale B', query: 'stale-b' }
          ]
        },
        t: translate
      });
    });
    navigation = new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);
    const initialInput = {
      message: message('/help'),
      actor: actor(),
      page: {
        question: 'Initial page',
        choices: [
          { label: 'Assistant', query: 'assistant' },
          { label: 'Events', query: 'events' }
        ]
      },
      t: translate
    };
    await navigation.start(initialInput);
    const prompt = fixture.promptChoice.mock.calls[0]?.[0];
    const lock: FlowPromptLock = {
      flowPromptId: 'locked-help-old',
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: prompt?.subjectType,
      subjectId: prompt?.subjectId,
      voterIdentityId: 'identity:owner@c.us',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'assistant', label: 'Assistant', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    };
    fixture.persistLock(lock);
    const oldDispatch = fixture.promptHandler?.(lock, new MockTransportAdapter());
    await entered.promise;

    const freshStart = navigation.start({
      ...initialInput,
      message: message('/help', { id: 'fresh-help-message' }),
      page: {
        question: 'Fresh page',
        choices: [
          { label: 'Fresh A', query: 'fresh-a' },
          { label: 'Fresh B', query: 'fresh-b' }
        ]
      }
    });
    release.resolve();
    await oldDispatch;
    await freshStart;

    expect(fixture.promptChoice).toHaveBeenCalledTimes(2);
    expect(fixture.promptChoice.mock.calls[1]?.[0]).toMatchObject({
      question: 'Fresh page'
    });
    expect(fixture.cancelStandalonePromptIds).toHaveBeenCalledWith(expect.objectContaining({
      ids: expect.arrayContaining(['locked-help-old'])
    }));
  });

  it('retires a menu whose delivery finishes after another command starts without cancelling its replacement', async () => {
    const fixture = flowEngineStub();
    const entered = deferred<void>();
    const release = deferred<void>();
    fixture.promptChoice.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return {
        flowPromptId: 'slow-menu',
        messageIds: ['slow-message'],
        hasPollMessages: true,
        deliveryCompletedNow: true
      };
    });
    const navigation = new HelpNavigationPrompt(fixture.engine, vi.fn(), 'runtime-1', resolveStableIdentityById);
    const initial = navigation.start(menu());
    await entered.promise;
    await navigation.acceptCommand({ message: message('/events create'), actor: actor() });
    await navigation.start(menu({ id: 'replacement' }));
    release.resolve();
    await initial;
    expect(fixture.cancelStandalonePromptIds).toHaveBeenLastCalledWith(expect.objectContaining({ ids: ['slow-menu'] }));
    expect(fixture.activePrompts.size).toBe(1);
  });

  it.each(['stickers', 'events', 'core'])('retires help before an accepted %s command runs, even if it fails', async (namespace) => {
    const fixture = flowEngineStub();
    const navigation = new HelpNavigationPrompt(fixture.engine, vi.fn(), 'runtime-1', resolveStableIdentityById);
    await navigation.start(menu());
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    router.onAccepted(input => navigation.acceptCommand(input));
    const entered = deferred<void>();
    const release = deferred<void>();
    router.register(namespace, '*', async () => {
      expect(fixture.activePrompts.size).toBe(0);
      entered.resolve();
      await release.promise;
      throw new Error('command failed after handoff');
    });
    const running = route(router, `/${namespace} run`);
    await entered.promise;
    expect(fixture.activePrompts.size).toBe(0);
    release.resolve();
    await running;
    expect(fixture.activePrompts.size).toBe(0);
  });

  it('keeps help available after unknown or denied commands and retires it before target selection', async () => {
    const fixture = flowEngineStub();
    const navigation = new HelpNavigationPrompt(fixture.engine, vi.fn(), 'runtime-1', resolveStableIdentityById);
    await navigation.start(menu());
    const authorize = vi.fn().mockResolvedValue({ allowed: false });
    const router = new CommandRouter({ authorize } as never);
    router.onAccepted(input => navigation.acceptCommand(input));
    router.register('events', '*', vi.fn());
    await route(router, '/unknown');
    await route(router, '/events create');
    expect(fixture.activePrompts.size).toBe(1);
    authorize.mockResolvedValue({ allowed: false, privateManagedTargetSelection: { candidates: [] } });
    expect((await route(router, '/events create')).privateManagedTargetSelection).toBeDefined();
    expect(fixture.activePrompts.size).toBe(0);
  });

  it('fresh help replaces older navigation across scope and locale changes; a leaf ends navigation', async () => {
    const fixture = flowEngineStub();
    const navigation = new HelpNavigationPrompt(fixture.engine, vi.fn(), 'runtime-1', resolveStableIdentityById);
    await navigation.start(menu());
    await navigation.start({ ...menu({ id: 'new-locale' }), privateManagedTargetId: 'other-scope', t: () => 'Portuguese' });
    expect(fixture.activePrompts.size).toBe(1);
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    router.onAccepted(input => navigation.acceptCommand(input));
    router.register('help', '*', async () => ({ handled: true, text: 'Final command instructions' }));
    await route(router, '/help events create');
    expect(fixture.activePrompts.size).toBe(0);
  });

  it('keeps the next page when a parent selection retries after delivery but before acknowledgement', async () => {
    const fixture = flowEngineStub();
    let navigation!: HelpNavigationPrompt;
    let failOnce = true;
    const execute = vi.fn(async (input) => {
      await navigation.start({ ...menu(), message: input.message, actor: input.actor });
      if (failOnce) { failOnce = false; throw new Error('interrupted after delivery'); }
    });
    navigation = new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);
    await navigation.start(menu());
    const prompt = fixture.promptChoice.mock.calls[0]![0];
    const lock: FlowPromptLock = {
      flowPromptId: 'help-prompt-1', purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: prompt.subjectType, subjectId: prompt.subjectId,
      voterIdentityId: 'identity:owner@c.us', voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'events', label: 'Events', number: 1 }], selectionRule: PollSelectionRule.SINGLE
    };
    fixture.persistLock(lock);
    await expect(fixture.promptHandler?.(lock, new MockTransportAdapter())).rejects.toThrow('interrupted');
    // Recover using a new runtime-local handler, as on process restart.
    navigation = new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);
    await fixture.promptHandler?.(lock, new MockTransportAdapter());
    expect(fixture.promptChoice).toHaveBeenCalledTimes(2);
    expect(fixture.activePrompts.size).toBe(1);
  });

  it('does not resurrect a retired selection after a restart or delayed callback', async () => {
    const fixture = flowEngineStub();
    const execute = vi.fn();
    const navigation = new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);
    await navigation.start(menu());
    const prompt = fixture.promptChoice.mock.calls[0]![0];
    const lock: FlowPromptLock = {
      flowPromptId: 'help-prompt-1', purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectType: prompt.subjectType, subjectId: prompt.subjectId,
      voterIdentityId: 'identity:owner@c.us', voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'events', label: 'Events', number: 1 }], selectionRule: PollSelectionRule.SINGLE
    };
    fixture.persistLock(lock);
    await navigation.acceptCommand({ message: message('/events create'), actor: actor() });
    new HelpNavigationPrompt(fixture.engine, execute, 'runtime-1', resolveStableIdentityById);
    await fixture.promptHandler?.(lock, new MockTransportAdapter());
    expect(execute).not.toHaveBeenCalled();
    expect(fixture.activePrompts.size).toBe(0);
  });

});

function flowEngineStub() {
  let promptHandler: ((
    lock: FlowPromptLock,
    transport: MockTransportAdapter
  ) => Promise<boolean | void> | boolean | void) | undefined;
  const activePrompts = new Map<string, any>();
  let nextId = 0;
  const promptChoice = vi.fn(async (input: any) => {
    const id = `help-prompt-${++nextId}`;
    activePrompts.set(id, input);
    return {
      flowPromptId: id,
      messageIds: [`message-${id}`],
      hasPollMessages: input.presentation !== 'text',
      deliveryCompletedNow: true
    };
  });
  const persistedLocks = new Map<string, FlowPromptLock>();
  const cancelPromptBySubject = vi.fn(async (input: {
    purpose: string;
    subjectId: string;
    includeLocked?: boolean | undefined;
  }) => {
    if (input.includeLocked) {
      for (const [flowPromptId, lock] of persistedLocks) {
        if (lock.purpose === input.purpose && lock.subjectId === input.subjectId) {
          persistedLocks.delete(flowPromptId);
        }
      }
    }
    return 0;
  });
  const listActiveStandalonePrompts = vi.fn(async (input: any) => {
    const rows = new Map([...activePrompts].filter(([, prompt]) => prompt.purpose === input.purpose
      && prompt.subjectType === input.subjectType && prompt.eligibleVoterIdentityIds.includes(input.identityId)));
    for (const [id, lock] of persistedLocks) {
      if (lock.purpose === input.purpose && lock.subjectType === input.subjectType && lock.voterIdentityId === input.identityId) rows.set(id, lock);
    }
    return [...rows].map(([id, prompt]) => ({ id, subjectId: prompt.subjectId }));
  });
  const cancelStandalonePromptIds = vi.fn(async (input: any) => {
    for (const id of input.ids) { activePrompts.delete(id); persistedLocks.delete(id); }
    return input.ids.length;
  });
  const listOpenPromptIds = vi.fn().mockResolvedValue([]);
  const listLockedPromptLocks = vi.fn().mockResolvedValue([]);
  const getLockedPromptLock = vi.fn(async (flowPromptId: string) => persistedLocks.get(flowPromptId));
  const acknowledgePromptLock = vi.fn(async (flowPromptId: string) => {
    activePrompts.delete(flowPromptId);
    return persistedLocks.delete(flowPromptId);
  });
  const reconcilePrompt = vi.fn().mockResolvedValue([]);
  const dispatchPromptObservationResults = vi.fn().mockResolvedValue(undefined);
  const engine: Partial<FlowEngine> = {
    registerPromptHandler: vi.fn((_purpose: string, handler: typeof promptHandler) => {
      promptHandler = handler;
    }),
    promptChoice,
    cancelPromptBySubject,
    listActiveStandalonePrompts,
    cancelStandalonePromptIds,
    listOpenPromptIds,
    listLockedPromptLocks,
    getLockedPromptLock,
    acknowledgePromptLock,
    reconcilePrompt,
    dispatchPromptObservationResults,
    dispatchPromptLock: vi.fn(async (lock, transport) => {
      const handled = await promptHandler?.(lock, transport as MockTransportAdapter);
      return handled !== false;
    })
  };
  return {
    engine: engine as FlowEngine,
    activePrompts,
    promptChoice,
    cancelPromptBySubject,
    listActiveStandalonePrompts,
    cancelStandalonePromptIds,
    listOpenPromptIds,
    listLockedPromptLocks,
    getLockedPromptLock,
    acknowledgePromptLock,
    reconcilePrompt,
    dispatchPromptObservationResults,
    persistLock(lock: FlowPromptLock) {
      persistedLocks.set(lock.flowPromptId, lock);
    },
    get promptHandler() {
      return promptHandler;
    }
  };
}

function actor() {
  return testMessageActor('owner@c.us', ['owner@c.us', 'owner@lid'], {
    deliveryChatId: 'owner@c.us'
  });
}

function message(
  body: string,
  overrides: Partial<NormalizedMessage> = {}
): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'owner@c.us',
    authorWid: 'owner@c.us',
    senderWid: 'owner@c.us',
    fromMe: false,
    timestamp: new Date('2026-08-01T21:55:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private',
    ...overrides
  };
}

function translate(key: string): string {
  return key === 'core.router.commandFailed' ? 'Command failed.' : key;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function menu(overrides: Partial<NormalizedMessage> = {}) {
  return { message: message('/help', overrides), actor: actor(),
    page: { question: 'Help', choices: [{ label: 'Events', query: 'events' }, { label: 'Stickers', query: 'stickers' }] }, t: translate };
}

function route(router: CommandRouter, body: string) {
  return router.route({ message: message(body), actor: actor(), command: parseCommand(body)!, transport: new MockTransportAdapter() });
}
