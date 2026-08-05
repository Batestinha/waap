import { describe, expect, it, vi } from 'vitest';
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

    expect(fixture.cancelPromptBySubject).toHaveBeenCalledWith({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectId: expect.any(String),
      includeLocked: true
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

  it('falls back from a failed private poll to a registered text prompt', async () => {
    const fixture = flowEngineStub();
    fixture.promptChoice
      .mockRejectedValueOnce(new Error('poll unavailable'))
      .mockResolvedValueOnce({
        flowPromptId: 'help-text-prompt',
        messageIds: ['help-text-message']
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

    expect(fixture.cancelPromptBySubject).toHaveBeenCalledTimes(2);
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
    expect(fixture.cancelPromptBySubject).toHaveBeenLastCalledWith({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectId: prompt?.subjectId,
      includeLocked: true
    });
  });

  it('recancels after an already-started stale continuation finishes creating its prompt', async () => {
    const fixture = flowEngineStub();
    const staleCancellationEntered = deferred<void>();
    const releaseStaleCancellation = deferred<void>();
    fixture.cancelPromptBySubject.mockImplementation(async (input: {
      purpose: string;
      subjectId: string;
      includeLocked?: boolean | undefined;
    }) => {
      if (!input.includeLocked) {
        staleCancellationEntered.resolve();
        await releaseStaleCancellation.promise;
      }
      return 0;
    });
    let navigation!: HelpNavigationPrompt;
    const execute = vi.fn(async (input) => navigation.start({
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
    }));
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
      flowPromptId: 'locked-help-overlap',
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
    await staleCancellationEntered.promise;

    const freshStart = navigation.start({
      ...initialInput,
      message: message('/help', { id: 'fresh-overlap-message' }),
      page: {
        question: 'Fresh page',
        choices: [
          { label: 'Fresh A', query: 'fresh-a' },
          { label: 'Fresh B', query: 'fresh-b' }
        ]
      }
    });
    releaseStaleCancellation.resolve();
    await oldDispatch;
    await freshStart;

    expect(fixture.promptChoice).toHaveBeenCalledTimes(3);
    expect(fixture.promptChoice.mock.calls[1]?.[0]).toMatchObject({ question: 'Stale page' });
    expect(fixture.promptChoice.mock.calls[2]?.[0]).toMatchObject({ question: 'Fresh page' });
    expect(fixture.cancelPromptBySubject).toHaveBeenLastCalledWith({
      purpose: HELP_NAVIGATION_PROMPT_PURPOSE,
      subjectId: prompt?.subjectId,
      includeLocked: true
    });
  });
});

function flowEngineStub() {
  let promptHandler: ((
    lock: FlowPromptLock,
    transport: MockTransportAdapter
  ) => Promise<boolean | void> | boolean | void) | undefined;
  const promptChoice = vi.fn().mockResolvedValue({
    flowPromptId: 'help-prompt-1',
    messageIds: ['help-message-1']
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
  const listOpenPromptIds = vi.fn().mockResolvedValue([]);
  const listLockedPromptLocks = vi.fn().mockResolvedValue([]);
  const getLockedPromptLock = vi.fn(async (flowPromptId: string) => persistedLocks.get(flowPromptId));
  const acknowledgePromptLock = vi.fn(async (flowPromptId: string) => persistedLocks.delete(flowPromptId));
  const reconcilePrompt = vi.fn().mockResolvedValue([]);
  const dispatchPromptObservationResults = vi.fn().mockResolvedValue(undefined);
  const engine: Partial<FlowEngine> = {
    registerPromptHandler: vi.fn((_purpose: string, handler: typeof promptHandler) => {
      promptHandler = handler;
    }),
    promptChoice,
    cancelPromptBySubject,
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
    promptChoice,
    cancelPromptBySubject,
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
