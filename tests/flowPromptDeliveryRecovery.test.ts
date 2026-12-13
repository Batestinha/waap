import { ChatContext, FlowPromptStatus, FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FlowEngine,
  type FlowPromptLock,
  type FlowSessionSnapshot
} from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition, FlowState } from '../src/adminBot/flows/flowTypes';
import { parseRuntimeBoundPromptSubjectType, runtimeBoundPromptSubjectType } from '../src/adminBot/flows/runtimeBoundPrompt';
import type {
  NormalizedMessage,
  OutboundSendResult,
  SendTextOptions
} from '../src/platform/transport/transportTypes';
import { MockTransportAdapter } from './support/mockTransport';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

const identityAddresses = new IdentityAddressTestDouble();

const definition: FlowDefinition = {
  flowType: 'test.prompt-delivery-recovery.v1',
  t: (key) => {
    if (key === 'core.flow.expired') {
      return 'The interrupted flow was closed. Start again when ready.';
    }
    if (key === 'core.flow.startHelp') {
      return 'To leave this guided setup before it finishes, send /cancel.';
    }
    return key;
  },
  initialStepId: 'first',
  context: 'private',
  timeoutMinutes: 10,
  steps: {
    first: {
      id: 'first',
      kind: 'text',
      prompt: 'First prompt',
      nextStepId: 'second'
    },
    second: {
      id: 'second',
      kind: 'text',
      prompt: 'Second prompt'
    }
  }
};

describe('FlowEngine active-step prompt delivery recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('exposes a one-shot transport-ready promise without dispatching beforehand', async () => {
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    let resolved = false;
    void engine.whenTransportReady().then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(fixture.db.flowSession.findMany).not.toHaveBeenCalled();

    engine.markTransportReady();
    await engine.whenTransportReady();
    expect(resolved).toBe(true);
    engine.markTransportReady();
  });

  it('persists exact initial prefaces for choice and direct text prompts', async () => {
    const choiceDefinition = prefacedChoiceDefinition();
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    const promptChoice = vi.spyOn(engine, 'promptChoice').mockResolvedValue({
      flowPromptId: 'prefaced-prompt',
      messageIds: ['preface-message', 'question-message'],
      hasPollMessages: true,
      deliveryCompletedNow: true
    });

    await engine.startFlow({
      definition: choiceDefinition,
      message: privateMessage('/start'),
      initialPromptPreface: '  Exact operator text.\n'
    });

    expect(fixture.row?.stateJson).toMatchObject({
      promptDelivery: {
        prefaceText: '  Exact operator text.\n',
        status: 'delivered'
      }
    });
    expect(promptChoice).toHaveBeenCalledWith(expect.objectContaining({
      prefaceText: '  Exact operator text.\n'
    }), expect.anything());

    const directFixture = flowDbFixture();
    const directTransport = new IdempotencyCapturingTransport();
    const directEngine = new FlowEngine(
      directTransport,
      directFixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    await directEngine.startFlow({
      definition,
      message: privateMessage('/start'),
      initialPromptPreface: '  Direct operator text.\n'
    });

    const directState = directFixture.row?.stateJson as FlowState;
    const directKey = directState.promptDelivery?.deliveryKey;
    expect(directTransport.sentMessages.map((message) => (
      message.payload as { text: string }
    ).text)).toEqual([
      '  Direct operator text.\n',
      expect.stringContaining('First prompt')
    ]);
    expect(directTransport.idempotencyKeys).toEqual([
      `${directKey}:preface`,
      `${directKey}:prompt`
    ]);
    expect(directTransport.sendOptions).toEqual([
      expect.objectContaining({ requiredRemoteChatId: 'owner@c.us' }),
      expect.objectContaining({ requiredRemoteChatId: 'owner@c.us' })
    ]);
    expect(directState).toMatchObject({
      initialPromptDelivery: {
        deliveryKey: directKey,
        stepId: 'first',
        status: 'delivered'
      },
      promptDelivery: {
        deliveryKey: directKey,
        prefaceText: '  Direct operator text.\n',
        prefaceDeliveredAt: expect.any(String),
        prefaceMessageId: expect.any(String),
        status: 'delivered'
      }
    });
  });

  it('freezes resolved text and native mention metadata across a failed send and restart', async () => {
    const fixture = flowDbFixture();
    const transport = new IdempotencyCapturingTransport();
    transport.failOnSendNumber(1);
    const resolve = vi.fn(async () => ({ text: 'Hi @123, see @456@g.us', mentionedWids: ['123@c.us'],
      groupMentions: [{ groupJid: '456@g.us', groupSubject: 'Walks' }] }));
    const mentionDefinition: FlowDefinition = { ...definition, steps: { ...definition.steps,
      first: { ...definition.steps.first!, promptMessageForState: resolve } } };
    const engine = new FlowEngine(transport, fixture.db as never, undefined, undefined, 'runtime-1', undefined, undefined, identityAddresses);
    await expect(engine.startFlow({ definition: mentionDefinition, message: privateMessage('/start') })).rejects.toThrow('transport is not ready');
    const frozen = (fixture.row?.stateJson as FlowState).promptDelivery?.resolvedMessage;
    expect(frozen).toMatchObject({ text: expect.stringContaining('Hi @123, see @456@g.us'), mentionedWids: ['123@c.us'] });
    const retryResolve = vi.fn(async () => ({ text: 'Changed caption' }));
    const retryTransport = new IdempotencyCapturingTransport();
    const retry = new FlowEngine(retryTransport, fixture.db as never, undefined, undefined, 'runtime-1', undefined, undefined, identityAddresses);
    retry.register({ ...mentionDefinition, steps: { ...mentionDefinition.steps, first: { ...mentionDefinition.steps.first!, promptMessageForState: retryResolve } } });
    await expect(retry.ensureInitialPromptDelivered('flow-session-1')).resolves.toBe(true);
    expect(retryResolve).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(retryTransport.sentMessages[0]?.payload).toMatchObject({ text: frozen!.text, options: {
      mentionedWids: ['123@c.us'], groupMentions: [{ groupJid: '456@g.us', groupSubject: 'Walks' }]
    } });
  });

  it('rejects a non-choice preface with private fallback before creating a session', async () => {
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    await expect(engine.startFlow({
      definition,
      message: privateMessage('/start'),
      initialPromptPreface: 'Direct preface',
      privateDeliveryFallback: {
        chatId: 'origin@g.us',
        mentionedWids: ['owner@c.us']
      }
    })).rejects.toThrow('cannot use a private delivery fallback');
    expect(fixture.db.flowSession.create).not.toHaveBeenCalled();
  });

  it('resumes a direct prompt after restart without resending its acknowledged preface', async () => {
    const fixture = flowDbFixture();
    const firstTransport = new IdempotencyCapturingTransport();
    firstTransport.failOnSendNumber(2);
    const firstEngine = new FlowEngine(
      firstTransport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    await expect(firstEngine.startFlow({
      definition,
      message: privateMessage('/start'),
      initialPromptPreface: 'Declined suggestion notice'
    })).rejects.toThrow('transport is not ready');

    const interruptedState = fixture.row?.stateJson as FlowState;
    const deliveryKey = interruptedState.promptDelivery?.deliveryKey;
    expect(firstTransport.idempotencyKeys).toEqual([
      `${deliveryKey}:preface`,
      `${deliveryKey}:prompt`
    ]);
    expect(interruptedState).toMatchObject({
      initialPromptDelivery: { deliveryKey, status: 'pending' },
      promptDelivery: {
        deliveryKey,
        status: 'dispatching',
        prefaceDeliveredAt: expect.any(String)
      }
    });

    const recoveryTransport = new IdempotencyCapturingTransport();
    const recoveryEngine = new FlowEngine(
      recoveryTransport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    recoveryEngine.register(definition);

    await expect(recoveryEngine.ensureInitialPromptDelivered('flow-session-1'))
      .resolves.toBe(true);
    expect(recoveryTransport.idempotencyKeys).toEqual([`${deliveryKey}:prompt`]);
    expect(recoveryTransport.sentMessages).toHaveLength(1);
    expect(fixture.row?.stateJson).toMatchObject({
      initialPromptDelivery: { deliveryKey, status: 'delivered' },
      promptDelivery: { deliveryKey, status: 'delivered' }
    });
  });

  it('retries an ambiguously acknowledged direct preface with the same durable key', async () => {
    const fixture = flowDbFixture();
    const originalUpdateMany = fixture.db.flowSession.updateMany.getMockImplementation()!;
    let rejectPrefaceReceipt = true;
    fixture.db.flowSession.updateMany.mockImplementation(async (args: any) => {
      const delivery = (args.data.stateJson as FlowState | undefined)?.promptDelivery;
      if (delivery?.prefaceDeliveredAt && rejectPrefaceReceipt) {
        rejectPrefaceReceipt = false;
        return { count: 0 };
      }
      return originalUpdateMany(args);
    });
    const transport = new IdempotencyCapturingTransport();
    const firstEngine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    await expect(firstEngine.startFlow({
      definition,
      message: privateMessage('/start'),
      initialPromptPreface: 'Retry-safe notice'
    })).rejects.toThrow('preface delivery could not be durably acknowledged');
    const deliveryKey = (fixture.row?.stateJson as FlowState).promptDelivery?.deliveryKey;

    const recoveryEngine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    recoveryEngine.register(definition);
    await expect(recoveryEngine.ensureInitialPromptDelivered('flow-session-1'))
      .resolves.toBe(true);

    expect(transport.idempotencyKeys).toEqual([
      `${deliveryKey}:preface`,
      `${deliveryKey}:preface`,
      `${deliveryKey}:prompt`
    ]);
    expect(fixture.row?.stateJson).toMatchObject({
      initialPromptDelivery: { deliveryKey, status: 'delivered' },
      promptDelivery: {
        deliveryKey,
        status: 'delivered',
        prefaceDeliveredAt: expect.any(String)
      }
    });
  });

  it('retains delivered initial-prompt evidence across advancement and completion', async () => {
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      new IdempotencyCapturingTransport(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    await engine.startFlow({
      definition,
      message: privateMessage('/start'),
      initialPromptPreface: 'Initial notice'
    });
    const initialEvidence = (fixture.row?.stateJson as FlowState).initialPromptDelivery;
    expect(initialEvidence).toMatchObject({ status: 'delivered', stepId: 'first' });

    await engine.handleFlowInput(privateMessage('first answer'), 'first answer');
    expect(fixture.row).toMatchObject({
      status: FlowSessionStatus.ACTIVE,
      stateJson: {
        currentStepId: 'second',
        initialPromptDelivery: initialEvidence
      }
    });

    await engine.handleFlowInput(privateMessage('second answer'), 'second answer');
    expect(fixture.row).toMatchObject({
      status: FlowSessionStatus.COMPLETED,
      stateJson: { initialPromptDelivery: initialEvidence }
    });
    await expect(engine.ensureInitialPromptDelivered('flow-session-1'))
      .resolves.toBe(true);
  });

  it('returns delivered initial evidence for inactive sessions and rejects inactive pending evidence', async () => {
    const deliveredState = initialDeliveryState('delivered');
    const deliveredSession = flowSession(deliveredState);
    deliveredSession.status = FlowSessionStatus.COMPLETED;
    const deliveredEngine = new FlowEngine(
      new MockTransportAdapter(),
      flowDbFixture(deliveredSession).db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    await expect(deliveredEngine.ensureInitialPromptDelivered('flow-session-1'))
      .resolves.toBe(true);

    const pendingSession = flowSession(initialDeliveryState('pending'));
    pendingSession.status = FlowSessionStatus.CANCELLED;
    const pendingEngine = new FlowEngine(
      new MockTransportAdapter(),
      flowDbFixture(pendingSession).db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    await expect(pendingEngine.ensureInitialPromptDelivered('flow-session-1'))
      .resolves.toBe(false);
  });

  it('deduplicates an inactive identity flow from durable initial delivery evidence', async () => {
    const duplicateSession = {
      ...flowSession(initialDeliveryState('delivered')),
      status: FlowSessionStatus.COMPLETED,
      externalIdempotencyKey: 'completed-identity-flow'
    };
    const fixture = flowDbFixture(duplicateSession);
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    await expect(engine.startFlowForIdentity({
      definition,
      actorIdentityId: 'identity:owner@c.us',
      externalIdempotencyKey: 'completed-identity-flow',
      origin: { chatId: 'origin@g.us', context: 'group' }
    })).resolves.toEqual({
      flowSessionId: 'flow-session-1',
      deduplicated: true
    });
    expect(fixture.db.flowSession.create).not.toHaveBeenCalled();
  });

  it('preserves initial evidence when a custom resolver returns replacement error state', async () => {
    const resolverDefinition: FlowDefinition = {
      ...definition,
      steps: {
        first: {
          ...definition.steps.first!,
          resolveInput: () => ({
            status: 'error',
            state: {
              currentStepId: 'first',
              history: [],
              data: { custom: true }
            },
            reply: 'Try again'
          })
        },
        second: definition.steps.second!
      }
    };
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    await engine.startFlow({ definition: resolverDefinition, message: privateMessage('/start') });
    const evidence = (fixture.row?.stateJson as FlowState).initialPromptDelivery;
    await engine.handleFlowInput(privateMessage('bad input'), 'bad input');

    expect(fixture.row?.stateJson).toMatchObject({
      data: { custom: true },
      initialPromptDelivery: evidence
    });
  });

  it('preserves a durable initial prompt failure and completes the exact duplicate through the barrier', async () => {
    const choiceDefinition = prefacedChoiceDefinition();
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    const promptChoice = vi.spyOn(engine, 'promptChoice')
      .mockRejectedValueOnce(new Error('poll failed after the preface'))
      .mockResolvedValueOnce({
        flowPromptId: 'prefaced-prompt',
        messageIds: ['preface-message', 'question-message'],
        hasPollMessages: true,
        deliveryCompletedNow: true
      });
    const onSessionStartFailed = vi.fn();
    const input = {
      definition: choiceDefinition,
      actorIdentityId: 'identity:owner@c.us',
      externalIdempotencyKey: 'external-prefaced-flow',
      origin: { chatId: 'community@g.us', context: 'group' as const },
      initialPromptPreface: 'The suggestion was declined.',
      onSessionCreated: vi.fn(),
      onSessionStartFailed
    };

    await expect(engine.startFlowForIdentity(input))
      .rejects.toThrow('poll failed after the preface');
    expect(fixture.row).toMatchObject({
      status: FlowSessionStatus.ACTIVE,
      externalIdempotencyKey: 'external-prefaced-flow',
      stateJson: {
        promptDelivery: {
          status: 'dispatching',
          prefaceText: 'The suggestion was declined.'
        }
      }
    });
    expect(onSessionStartFailed).not.toHaveBeenCalled();

    await expect(engine.startFlowForIdentity(input)).resolves.toMatchObject({
      flowSessionId: 'flow-session-1',
      deduplicated: true
    });
    expect(promptChoice).toHaveBeenCalledTimes(2);
    expect(promptChoice.mock.calls[1]?.[0]).toMatchObject({
      prefaceText: 'The suggestion was declined.'
    });
    expect(fixture.row?.stateJson).toMatchObject({
      promptDelivery: { status: 'delivered' }
    });
  });

  it('does not report success until the delivered-state acknowledgement is durable', async () => {
    const choiceDefinition = prefacedChoiceDefinition();
    const fixture = flowDbFixture();
    const originalUpdateMany = fixture.db.flowSession.updateMany.getMockImplementation()!;
    let rejectDeliveredAcknowledgement = true;
    fixture.db.flowSession.updateMany.mockImplementation(async (args: any) => {
      const nextStatus = (args.data.stateJson as FlowState | undefined)
        ?.promptDelivery?.status;
      if (nextStatus === 'delivered' && rejectDeliveredAcknowledgement) {
        rejectDeliveredAcknowledgement = false;
        return { count: 0 };
      }
      return originalUpdateMany(args);
    });
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    const promptChoice = vi.spyOn(engine, 'promptChoice').mockResolvedValue({
      flowPromptId: 'prefaced-prompt',
      messageIds: ['preface-message', 'question-message'],
      hasPollMessages: true,
      deliveryCompletedNow: true
    });

    await expect(engine.startFlow({
      definition: choiceDefinition,
      message: privateMessage('/start'),
      initialPromptPreface: 'Durable first.'
    })).rejects.toThrow('could not be durably acknowledged');
    expect(fixture.row?.stateJson).toMatchObject({
      promptDelivery: { status: 'dispatching' }
    });

    await expect(engine.ensureInitialPromptDelivered('flow-session-1'))
      .resolves.toBe(true);
    expect(promptChoice).toHaveBeenCalledTimes(2);
    expect(fixture.row?.stateJson).toMatchObject({
      promptDelivery: { status: 'delivered' }
    });
  });

  it('gates input received while the current prompt is still being delivered', async () => {
    const pendingState: FlowState = {
      currentStepId: 'first',
      history: [],
      data: {},
      promptDelivery: {
        deliveryKey: 'flow-step:pending-input-gate',
        stepId: 'first',
        status: 'dispatching',
        updatedAt: '2026-08-05T10:00:00.000Z'
      }
    };
    const fixture = flowDbFixture(flowSession(pendingState));
    const transport = new IdempotencyCapturingTransport();
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    engine.register(definition);
    const barrier = vi.spyOn(engine, 'ensureSessionStepPromptDelivered').mockResolvedValue(true);

    await engine.handleFlowInput(privateMessage('premature answer'), 'premature answer');

    expect(barrier).toHaveBeenCalledWith('flow-session-1');
    expect(fixture.row?.stateJson).toEqual(pendingState);
    expect(transport.sentMessages).toEqual([]);
  });

  it('persists a distinct stable idempotency key for every delivered text step', async () => {
    const transport = new IdempotencyCapturingTransport();
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    await engine.startFlow({ definition, message: privateMessage('/start') });
    await engine.handleFlowInput(privateMessage('answer'), 'answer');

    expect(transport.idempotencyKeys).toHaveLength(2);
    expect(transport.idempotencyKeys[0]).toMatch(/^flow-step:/);
    expect(transport.idempotencyKeys[1]).toMatch(/^flow-step:/);
    expect(transport.idempotencyKeys[1]).not.toBe(transport.idempotencyKeys[0]);
    expect(fixture.row?.stateJson).toMatchObject({
      currentStepId: 'second',
      promptDelivery: {
        deliveryKey: transport.idempotencyKeys[1],
        stepId: 'second',
        status: 'delivered'
      }
    });
  });

  it('backs off and replays a later-step prompt after a transient live send failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T10:00:00.000Z'));
    const transport = new IdempotencyCapturingTransport();
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    await engine.startFlow({ definition, message: privateMessage('/start') });
    engine.markTransportReady();
    await vi.advanceTimersByTimeAsync(0);
    transport.failNextSend();

    await expect(engine.handleFlowInput(privateMessage('answer'), 'answer'))
      .rejects.toThrow('transport is not ready');

    const firstStepKey = transport.idempotencyKeys[0];
    const secondStepKey = transport.idempotencyKeys[1];
    expect(secondStepKey).toMatch(/^flow-step:/);
    expect(secondStepKey).not.toBe(firstStepKey);
    expect(fixture.row?.stateJson).toMatchObject({
      currentStepId: 'second',
      promptDelivery: {
        deliveryKey: secondStepKey,
        stepId: 'second',
        status: 'dispatching'
      }
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(transport.idempotencyKeys).toEqual([firstStepKey, secondStepKey]);

    await vi.advanceTimersByTimeAsync(1);
    expect(transport.idempotencyKeys).toEqual([firstStepKey, secondStepKey, secondStepKey]);
    expect(fixture.row?.stateJson).toMatchObject({
      currentStepId: 'second',
      promptDelivery: {
        deliveryKey: secondStepKey,
        stepId: 'second',
        status: 'delivered'
      }
    });
  });

  it('replays a pending text prompt after restart with its persisted idempotency key', async () => {
    const deliveryKey = 'flow-step:persisted-delivery-key';
    const fixture = flowDbFixture(flowSession({
      currentStepId: 'first',
      history: [],
      data: {},
      promptDelivery: {
        deliveryKey,
        stepId: 'first',
        status: 'pending',
        updatedAt: '2026-08-03T00:00:00.000Z'
      }
    }));
    const transport = new IdempotencyCapturingTransport();
    const engineAfterRestart = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    engineAfterRestart.register(definition);
    engineAfterRestart.markTransportReady();

    await vi.waitFor(() => {
      expect(transport.idempotencyKeys).toEqual([deliveryKey]);
      expect(fixture.row?.stateJson).toMatchObject({
        promptDelivery: { deliveryKey, status: 'delivered' }
      });
    });
  });

  it('backs off and retries a durable prompt when registration precedes transport readiness', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T10:00:00.000Z'));
    const deliveryKey = 'flow-step:transport-not-ready';
    const fixture = flowDbFixture(flowSession({
      currentStepId: 'first',
      history: [],
      data: {},
      promptDelivery: {
        deliveryKey,
        stepId: 'first',
        status: 'pending',
        updatedAt: '2026-08-03T09:59:00.000Z'
      }
    }));
    const transport = new IdempotencyCapturingTransport(1);
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    engine.register(definition);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.idempotencyKeys).toEqual([]);

    engine.markTransportReady();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.idempotencyKeys).toEqual([deliveryKey]);
    expect(fixture.row?.stateJson).toMatchObject({
      promptDelivery: { deliveryKey, status: 'dispatching' }
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport.idempotencyKeys).toEqual([deliveryKey, deliveryKey]);
    expect(fixture.row?.stateJson).toMatchObject({
      promptDelivery: { deliveryKey, status: 'delivered' }
    });
  });

  it('cancels a preparation interrupted by a crash and sends one idempotent retry notice', async () => {
    const deliveryKey = 'flow-step:interrupted-preparation';
    const fixture = flowDbFixture(flowSession({
      currentStepId: 'first',
      history: [],
      data: {},
      promptDelivery: {
        deliveryKey,
        stepId: 'first',
        status: 'preparing',
        updatedAt: '2026-08-03T00:00:00.000Z'
      }
    }));
    const transport = new IdempotencyCapturingTransport();
    const engineAfterRestart = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    engineAfterRestart.register(definition);
    engineAfterRestart.markTransportReady();

    await vi.waitFor(() => {
      expect(fixture.row?.status).toBe(FlowSessionStatus.CANCELLED);
      expect(transport.idempotencyKeys).toEqual([`${deliveryKey}:preparation-failed`]);
    });
    expect(transport.sentMessages).toMatchObject([{
      chatId: 'owner@c.us',
      kind: 'text',
      payload: { text: 'The interrupted flow was closed. Start again when ready.' }
    }]);
    expect(transport.sentMessages).not.toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ text: 'First prompt' })
    }));
  });

  it('acknowledges a completed durable choice prompt through its persisted delivery key', async () => {
    const choiceDefinition: FlowDefinition = {
      ...definition,
      initialStepId: 'choice',
      steps: {
        choice: {
          id: 'choice',
          kind: 'choice',
          prompt: 'Choose',
          options: [{ label: 'One', value: 'one' }]
        }
      }
    };
    const fixture = flowDbFixture(flowSession({
      currentStepId: 'choice',
      history: [],
      data: {},
      promptDelivery: {
        deliveryKey: 'flow-step:choice-key',
        stepId: 'choice',
        status: 'dispatching',
        attemptId: 'attempt-before-crash',
        updatedAt: '2026-08-03T00:00:00.000Z'
      }
    }));
    const transport = new IdempotencyCapturingTransport();
    const engineAfterRestart = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    const promptChoice = vi.spyOn(engineAfterRestart, 'promptChoice').mockResolvedValue({
      flowPromptId: 'flow-prompt-1',
      messageIds: ['message-1'],
      hasPollMessages: true,
      deliveryCompletedNow: false
    });

    engineAfterRestart.register(choiceDefinition);
    engineAfterRestart.markTransportReady();

    await vi.waitFor(() => {
      expect(fixture.row?.stateJson).toMatchObject({
        promptDelivery: { deliveryKey: 'flow-step:choice-key', status: 'delivered' }
      });
    });
    expect(promptChoice).toHaveBeenCalledWith(expect.objectContaining({
      questionSendOptions: { idempotencyKey: 'flow-step:choice-key' }
    }), transport);
    expect(transport.sentMessages).toEqual([]);
  });

  it('pages a new private menu and records the page before dispatch', async () => {
    const fixture = flowDbFixture();
    const engine = new FlowEngine(new MockTransportAdapter(), fixture.db as never, undefined, undefined,
      'runtime-1', undefined, undefined, identityAddresses);
    const prompt = vi.spyOn(engine, 'promptChoice').mockResolvedValue({
      flowPromptId: 'paged', messageIds: ['page-1'], hasPollMessages: false, deliveryCompletedNow: true
    });
    const options = Array.from({ length: 13 }, (_, index) => ({ label: 'Option ' + index, value: 'value-' + index }));
    await engine.startFlow({ definition: { ...definition, initialStepId: 'choice',
      steps: { choice: { id: 'choice', kind: 'choice', prompt: 'Choose', options } } }, message: privateMessage('/start') });
    expect(fixture.row?.stateJson).toMatchObject({ promptDelivery: { status: 'delivered', menuPage: 0 } });
    const sent = prompt.mock.calls[0]![0];
    expect(sent.options).toHaveLength(10);
    expect(sent.options.at(-1)).toMatchObject({ id: 'core-flow-page-next', suppressLockNotice: true });
    expect(sent.options[8]).toMatchObject({ id: 'option-9', flowValue: 'value-8' });
  });

  it('resumes an incomplete durable choice prompt without a count-or-delete recovery path', async () => {
    const deliveryKey = 'flow-step:partial-choice';
    const options = Array.from({ length: 13 }, (_, index) => ({
      label: `Option ${index + 1}`,
      value: `option-${index + 1}`
    }));
    const choiceDefinition: FlowDefinition = {
      ...definition,
      initialStepId: 'choice',
      steps: {
        choice: {
          id: 'choice',
          kind: 'choice',
          prompt: 'Choose',
          options
        }
      }
    };
    const fixture = flowDbFixture(flowSession({
      currentStepId: 'choice',
      history: [],
      data: {},
      promptDelivery: {
        deliveryKey,
        stepId: 'choice',
        status: 'dispatching',
        attemptId: 'attempt-before-crash',
        updatedAt: '2026-08-03T09:59:00.000Z'
      }
    }));
    const transport = new IdempotencyCapturingTransport();
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    const promptChoice = vi.spyOn(engine, 'promptChoice').mockResolvedValue({
      flowPromptId: 'partial-prompt',
      messageIds: [`${deliveryKey}:poll:0`, `${deliveryKey}:poll:1`],
      hasPollMessages: true,
      deliveryCompletedNow: true
    });

    engine.register(choiceDefinition);
    engine.markTransportReady();

    await vi.waitFor(() => {
      expect(fixture.row?.stateJson).toMatchObject({
        promptDelivery: { status: 'delivered', deliveryKey }
      });
    });
    expect(promptChoice).toHaveBeenCalledWith(expect.objectContaining({
      questionSendOptions: { idempotencyKey: deliveryKey },
      options: expect.arrayContaining([
        expect.objectContaining({ id: 'option-1', label: 'Option 1' }),
        expect.objectContaining({ id: 'option-13', label: 'Option 13' })
      ])
    }), transport);
    expect('deleteMany' in fixture.db.flowPrompt).toBe(false);
  });

  it('does not force text presentation for a private choice with an origin-group fallback', async () => {
    const choiceDefinition: FlowDefinition = {
      ...definition,
      initialStepId: 'choice',
      steps: {
        choice: {
          id: 'choice',
          kind: 'choice',
          prompt: 'Choose',
          options: [{ label: 'One', value: 'one' }]
        }
      }
    };
    const fixture = flowDbFixture();
    const transport = new IdempotencyCapturingTransport();
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    const promptChoice = vi.spyOn(engine, 'promptChoice').mockResolvedValue({
      flowPromptId: 'flow-prompt-1',
      messageIds: ['message-1'],
      hasPollMessages: true,
      deliveryCompletedNow: true
    });

    await engine.startPrivateContinuation({
      definition: choiceDefinition,
      originMessage: {
        ...privateMessage('/start'),
        chatId: 'origin@g.us',
        authorWid: 'owner@c.us',
        context: 'group'
      },
      recipientWid: 'owner@c.us',
      privateDeliveryFallback: {
        chatId: 'origin@g.us',
        mentionedWids: ['owner@c.us'],
        quotedMessageId: 'message-/start'
      }
    });

    const persistedDeliveryKey = (fixture.row?.stateJson as FlowState | undefined)?.promptDelivery?.deliveryKey;
    expect(promptChoice).toHaveBeenCalledWith(expect.objectContaining({
      privateDeliveryFallback: {
        chatId: 'origin@g.us',
        mentionedWids: ['owner@c.us'],
        quotedMessageId: 'message-/start'
      },
      questionSendOptions: { idempotencyKey: persistedDeliveryKey }
    }), transport);
    expect(promptChoice.mock.calls[0]?.[0].presentation).toBeUndefined();
    const subject = parseRuntimeBoundPromptSubjectType(
      promptChoice.mock.calls[0]?.[0].subjectType
    );
    expect(subject).toMatchObject({
      runtimeBindingId: 'runtime-1',
      subjectType: 'FlowSession'
    });
  });

  it('recovers and acknowledges a locked intermediate choice after restart', async () => {
    const locked = lockedChoiceFixture();
    const transport = new IdempotencyCapturingTransport();
    const engine = new FlowEngine(
      transport,
      locked.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );

    engine.register(locked.definition);
    engine.markTransportReady();

    await vi.waitFor(() => {
      expect(locked.session.stateJson).toMatchObject({
        currentStepId: 'second',
        history: ['choice'],
        promptDelivery: { status: 'delivered', stepId: 'second' }
      });
      expect(locked.prompt.status).toBe(FlowPromptStatus.CANCELLED);
    });
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@c.us',
      payload: expect.objectContaining({ text: expect.stringContaining('Second prompt') })
    }));
  });

  it('waits for exact choice delivery and fallback routing before consuming a fast lock', async () => {
    const locked = lockedChoiceFixture({
      deliveryStatus: 'dispatching',
      initialStatus: 'pending'
    });
    const transport = new IdempotencyCapturingTransport();
    const engine = new FlowEngine(
      transport,
      locked.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    engine.register(locked.definition);

    const handler = vi.fn(async () => {
      expect(locked.session.chatId).toBe('origin@g.us');
      expect(locked.session.stateJson).toMatchObject({
        currentStepId: 'second',
        history: ['choice'],
        initialPromptDelivery: {
          deliveryKey: locked.deliveryKey,
          status: 'delivered'
        }
      });
      return true;
    });
    engine.registerPromptHandler(locked.lock.purpose, handler);

    let finishInFlightDelivery!: () => void;
    const inFlightDelivery = new Promise<{ status: 'delivered' }>((resolve) => {
      finishInFlightDelivery = () => {
        const state = locked.session.stateJson as FlowState;
        Object.assign(locked.session, {
          chatId: 'origin@g.us',
          conversationChatId: 'origin@g.us',
          conversationContext: ChatContext.GROUP
        });
        locked.session.stateJson = {
          ...state,
          initialPromptDelivery: {
            ...state.initialPromptDelivery!,
            status: 'delivered',
            updatedAt: new Date().toISOString()
          },
          promptDelivery: {
            ...state.promptDelivery!,
            status: 'delivered',
            updatedAt: new Date().toISOString()
          }
        };
        inFlightDeliveries.delete(locked.session.id);
        resolve({ status: 'delivered' });
      };
    });
    const inFlightDeliveries = (engine as unknown as {
      sessionStepPromptDeliveries: Map<string, Promise<{ status: 'delivered' }>>;
    }).sessionStepPromptDeliveries;
    inFlightDeliveries.set(locked.session.id, inFlightDelivery);

    let dispatchSettled = false;
    const dispatch = engine.dispatchPromptLock(locked.lock).finally(() => {
      dispatchSettled = true;
    });
    await vi.waitFor(() => {
      expect(locked.db.flowSession.findUnique).toHaveBeenCalled();
      expect(dispatchSettled).toBe(false);
      expect(handler).not.toHaveBeenCalled();
    });

    finishInFlightDelivery();

    await expect(dispatch).resolves.toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    expect(locked.prompt.status).toBe(FlowPromptStatus.CANCELLED);
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'origin@g.us',
      payload: expect.objectContaining({ text: expect.stringContaining('Second prompt') })
    }));
  });

  it('dispatches an exact consumed lock without advancing a newer loop of the same step', async () => {
    const locked = lockedChoiceFixture();
    const newerDeliveryKey = 'flow-step:locked-choice-loop-2';
    locked.session.stateJson = {
      ...(locked.session.stateJson as FlowState),
      currentStepId: 'choice',
      history: ['choice'],
      promptDelivery: {
        deliveryKey: newerDeliveryKey,
        stepId: 'choice',
        status: 'delivered',
        updatedAt: '2026-08-03T10:00:00.000Z'
      }
    };
    const engine = new FlowEngine(
      new IdempotencyCapturingTransport(),
      locked.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    const handler = vi.fn(() => true);
    engine.register(locked.definition);
    engine.registerPromptHandler(locked.lock.purpose, handler);

    await expect(engine.dispatchPromptLock(locked.lock)).resolves.toBe(true);

    expect(handler).toHaveBeenCalledOnce();
    expect(locked.session.stateJson).toMatchObject({
      currentStepId: 'choice',
      history: ['choice'],
      promptDelivery: { deliveryKey: newerDeliveryKey, status: 'delivered' }
    });
    expect(locked.prompt.status).toBe(FlowPromptStatus.CANCELLED);
  });

  it.each(['first', 'last'] as const)('recovers a durable Back lock in the %s position even when its business purpose is non-recoverable', async (position) => {
    const locked = lockedBackChoiceFixture();
    if (position === 'last') {
      const options = locked.prompt.optionsJson;
      locked.prompt.optionsJson = [...options].reverse().map((option, index) => ({ ...option, number: index + 1 }));
      locked.lock.selectedOptions[0]!.number = 2;
      locked.definition.steps.choice!.backOptionPosition = 'last';
    }
    const transport = new IdempotencyCapturingTransport();
    const engine = new FlowEngine(
      transport,
      locked.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    const businessHandler = vi.fn(() => true);
    engine.register(locked.definition);
    engine.registerPromptHandler(locked.lock.purpose, businessHandler);

    engine.markTransportReady();

    await vi.waitFor(() => expect(locked.prompt.status).toBe(FlowPromptStatus.CANCELLED));
    expect(businessHandler).not.toHaveBeenCalled();
    expect(locked.session.stateJson).toMatchObject({
      currentStepId: 'second',
      history: ['second'],
      data: { second: 'prior second' },
      navigationStack: []
    });
    expect(locked.db.flowPrompt.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: locked.prompt.id,
        flowSessionId: locked.session.id,
        stepId: 'choice',
        purpose: locked.prompt.purpose,
        subjectType: locked.prompt.subjectType,
        subjectId: locked.session.id,
        deliveryKey: locked.deliveryKey,
        lockedOptionIdsJson: { equals: ['core-flow-control-back'] },
        lockedByIdentityId: locked.session.identityId,
        status: FlowPromptStatus.LOCKED
      })
    }));
  });

  it('expires a locked Back prompt atomically instead of rewinding it', async () => {
    const locked = lockedBackChoiceFixture();
    locked.session.expiresAt = new Date(Date.now() - 1);
    locked.prompt.expiresAt = locked.session.expiresAt;
    const transport = new IdempotencyCapturingTransport();
    const engine = new FlowEngine(
      transport,
      locked.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    engine.register(locked.definition);

    await expect(engine.dispatchPromptLock(locked.lock)).resolves.toBe(true);

    expect(locked.session.status).toBe(FlowSessionStatus.EXPIRED);
    expect(locked.prompt.status).toBe(FlowPromptStatus.EXPIRED);
    expect((locked.session.stateJson as FlowState).currentStepId).toBe('choice');
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ text: expect.stringContaining('closed') })
    }));
  });

  it('terminalizes stale and malformed durable Back candidates without retrying forever', async () => {
    for (const kind of ['stale', 'malformed'] as const) {
      const locked = lockedBackChoiceFixture();
      if (kind === 'stale') {
        (locked.session.stateJson as FlowState).promptDelivery = {
          deliveryKey: 'flow-step:newer-choice',
          stepId: 'choice',
          status: 'delivered',
          updatedAt: '2026-08-03T10:00:00.000Z'
        };
      } else {
        locked.prompt.optionsJson = [{
          id: 'core-flow-control-back',
          label: 'Go back',
          number: 1,
          control: 'back'
        }] as unknown as typeof locked.prompt.optionsJson;
      }
      const engine = new FlowEngine(
        new IdempotencyCapturingTransport(),
        locked.db as never,
        undefined,
        undefined,
        'runtime-1',
        undefined,
        undefined,
        identityAddresses
      );
      engine.register(locked.definition);
      (engine as unknown as { transportReady: boolean }).transportReady = true;

      await expect((engine as unknown as {
        recoverBackPromptLocks(input: { purpose: string; limit: number }): Promise<unknown>;
      }).recoverBackPromptLocks({ purpose: locked.lock.purpose, limit: 100 }))
        .resolves.toMatchObject({ discovered: 1, handled: 0, skipped: 1, failed: 0 });
      expect(locked.prompt.status).toBe(FlowPromptStatus.CANCELLED);
    }
  });

  it('retains a durable Back lock for retry after a transient recovery read failure', async () => {
    const locked = lockedBackChoiceFixture();
    locked.db.flowPrompt.findUnique.mockRejectedValueOnce(new Error('database unavailable'));
    const engine = new FlowEngine(
      new IdempotencyCapturingTransport(),
      locked.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    engine.register(locked.definition);
    (engine as unknown as { transportReady: boolean }).transportReady = true;
    const recover = (engine as unknown as {
      recoverBackPromptLocks(input: { purpose: string; limit: number }): Promise<unknown>;
    }).recoverBackPromptLocks.bind(engine);

    await expect(recover({ purpose: locked.lock.purpose, limit: 100 }))
      .resolves.toMatchObject({ discovered: 1, handled: 0, skipped: 0, failed: 1 });
    expect(locked.prompt.status).toBe(FlowPromptStatus.LOCKED);

    await expect(recover({ purpose: locked.lock.purpose, limit: 100 }))
      .resolves.toMatchObject({ discovered: 1, handled: 1, skipped: 0, failed: 0 });
    expect(locked.prompt.status).toBe(FlowPromptStatus.CANCELLED);
  });

  it('rejects stale and malformed Back locks without invoking business handlers', async () => {
    const stale = lockedBackChoiceFixture();
    (stale.session.stateJson as FlowState).promptDelivery = {
      deliveryKey: 'flow-step:newer-choice',
      stepId: 'choice',
      status: 'delivered',
      updatedAt: '2026-08-03T10:00:00.000Z'
    };
    const staleHandler = vi.fn(() => true);
    const staleEngine = new FlowEngine(
      new IdempotencyCapturingTransport(),
      stale.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    staleEngine.register(stale.definition);
    staleEngine.registerPromptHandler(stale.lock.purpose, staleHandler);

    await expect(staleEngine.dispatchPromptLock(stale.lock)).resolves.toBe(false);
    expect(staleHandler).not.toHaveBeenCalled();
    expect(stale.prompt.status).toBe(FlowPromptStatus.LOCKED);

    const malformed = lockedBackChoiceFixture();
    malformed.lock.selectedOptions[0] = {
      id: 'core-flow-control-back',
      label: 'Go back',
      number: 1,
      control: 'back',
      suppressLockNotice: true
    };
    const malformedHandler = vi.fn(() => true);
    const malformedEngine = new FlowEngine(
      new IdempotencyCapturingTransport(),
      malformed.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    malformedEngine.register(malformed.definition);
    malformedEngine.registerPromptHandler(malformed.lock.purpose, malformedHandler);

    await expect(malformedEngine.dispatchPromptLock(malformed.lock)).resolves.toBe(false);
    expect(malformedHandler).not.toHaveBeenCalled();
    expect(malformed.prompt.status).toBe(FlowPromptStatus.LOCKED);
  });

  it.each(['unbound-subject', 'cross-session-subject', 'non-choice-step'] as const)(
    'rejects %s Back locks before business dispatch',
    async (kind) => {
      const locked = lockedBackChoiceFixture();
      if (kind === 'unbound-subject') {
        locked.prompt.subjectType = 'FlowSession';
        locked.lock.subjectType = 'FlowSession';
      } else if (kind === 'cross-session-subject') {
        locked.prompt.subjectId = 'flow-session-other';
        locked.lock.subjectId = 'flow-session-other';
      } else {
        locked.definition.steps.choice = {
          id: 'choice',
          kind: 'text',
          prompt: 'Not a choice'
        };
      }
      const handler = vi.fn(() => true);
      const engine = new FlowEngine(
        new IdempotencyCapturingTransport(),
        locked.db as never,
        undefined,
        undefined,
        'runtime-1',
        undefined,
        undefined,
        identityAddresses
      );
      engine.register(locked.definition);
      engine.registerPromptHandler(locked.lock.purpose, handler);

      await expect(engine.dispatchPromptLock(locked.lock)).resolves.toBe(false);
      expect(handler).not.toHaveBeenCalled();
      expect(locked.prompt.status).toBe(FlowPromptStatus.LOCKED);
      expect((locked.session.stateJson as FlowState).currentStepId).toBe('choice');
    }
  );

  it('scopes dedicated Back recovery discovery to this runtime subject type', async () => {
    const fixture = flowDbFixture();
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      identityAddresses
    );
    engine.register({
      ...definition,
      steps: {
        choice: {
          id: 'choice',
          kind: 'choice',
          prompt: 'Choose',
          options: [{ label: 'One', value: 'one' }]
        }
      }
    });

    engine.markTransportReady();

    await vi.waitFor(() => {
      expect(fixture.db.flowPrompt.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          subjectType: runtimeBoundPromptSubjectType({
            runtimeBindingId: 'runtime-1',
            subjectType: 'FlowSession'
          }),
          lockedOptionIdsJson: { equals: ['core-flow-control-back'] }
        })
      }));
    });
  });

  it('does not inspect or advance a flow session owned by another runtime', async () => {
    const initialState: FlowState = { currentStepId: 'first', history: [], data: {} };
    const fixture = flowDbFixture(flowSession(initialState));
    const foreignEngine = new FlowEngine(
      new MockTransportAdapter(),
      fixture.db as never,
      undefined,
      undefined,
      'runtime-2',
      undefined,
      undefined,
      identityAddresses
    );
    const lock: FlowPromptLock = {
      flowPromptId: 'foreign-prompt',
      purpose: 'flow.test.prompt-delivery-recovery.v1.first',
      flowSessionId: 'flow-session-1',
      stepId: 'first',
      subjectType: runtimeBoundPromptSubjectType({
        runtimeBindingId: 'runtime-1',
        subjectType: 'FlowSession'
      }),
      subjectId: 'flow-session-1',
      voterIdentityId: 'identity:owner@c.us',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'option-1', label: 'One', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    };

    await expect(foreignEngine.getSessionSnapshot('flow-session-1')).resolves.toBeUndefined();
    await expect(foreignEngine.dispatchPromptLock(lock)).resolves.toBe(false);
    expect(fixture.row?.stateJson).toEqual(initialState);
  });
});

describe('FlowEngine durable definition resolvers', () => {
  it('enforces exclusive, exact resolver prefix ownership', () => {
    const engine = resolverEngine(flowDbFixture().db);
    const resolve = vi.fn(async () => undefined);

    engine.registerDefinitionResolver({
      ownerId: 'owner-a',
      flowTypePrefix: 'test.dynamic.',
      resolve
    });

    expect(() => engine.registerDefinitionResolver({
      ownerId: 'owner-a',
      flowTypePrefix: 'test.dynamic.child.',
      resolve
    })).toThrow(/overlaps/);
    expect(() => engine.registerDefinitionResolver({
      ownerId: 'owner-b',
      flowTypePrefix: 'test.',
      resolve
    })).toThrow(/overlaps/);
    expect(() => engine.registerDefinitionResolver({
      ownerId: 'owner-b',
      flowTypePrefix: 'test.dynamic.',
      resolve
    })).toThrow(/overlaps/);
    expect(() => engine.registerDefinitionResolver({
      ownerId: ' owner-b',
      flowTypePrefix: 'test.sibling.',
      resolve
    })).toThrow(/trimmed/);
    expect(() => engine.registerDefinitionResolver({
      ownerId: 'owner-b',
      flowTypePrefix: 'test.sibling. ',
      resolve
    })).toThrow(/trimmed/);
    expect(() => engine.registerDefinitionResolver({
      ownerId: 'owner-b',
      flowTypePrefix: 'test.sibling.',
      resolve
    })).not.toThrow();
  });

  it('single-flights a flow type across session lookups', async () => {
    const fixture = flowDbFixture(flowSession({ currentStepId: 'first', history: [], data: {} }));
    const engine = resolverEngine(fixture.db);
    let release: ((value: FlowDefinition | undefined) => void) | undefined;
    const pending = new Promise<FlowDefinition | undefined>((resolve) => {
      release = resolve;
    });
    const resolve = vi.fn(() => pending);
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });

    const first = engine.ensureDefinitionForSession('flow-session-1');
    const second = engine.ensureDefinitionForSession('flow-session-1');
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    release?.(definition);

    await expect(Promise.all([first, second])).resolves.toEqual([definition, definition]);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched definitions without caching the failed resolution', async () => {
    const fixture = flowDbFixture(flowSession({ currentStepId: 'first', history: [], data: {} }));
    const engine = resolverEngine(fixture.db);
    const resolve = vi.fn()
      .mockResolvedValueOnce({ ...definition, flowType: 'test.wrong-flow-type' })
      .mockResolvedValueOnce(definition);
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });

    await expect(engine.ensureDefinitionForSession('flow-session-1'))
      .rejects.toThrow(/persisted flow type/);
    await expect(engine.ensureDefinitionForSession('flow-session-1')).resolves.toBe(definition);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('does not cache an unresolved definition lookup', async () => {
    const fixture = flowDbFixture(flowSession({ currentStepId: 'first', history: [], data: {} }));
    const engine = resolverEngine(fixture.db);
    const resolve = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(definition);
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });

    await expect(engine.ensureDefinitionForSession('flow-session-1')).resolves.toBeUndefined();
    await expect(engine.ensureDefinitionForSession('flow-session-1')).resolves.toBe(definition);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('resolves a missing definition before consuming live input', async () => {
    const fixture = flowDbFixture(flowSession({ currentStepId: 'first', history: [], data: {} }));
    const transport = new IdempotencyCapturingTransport();
    const engine = resolverEngine(fixture.db, transport);
    const resolve = vi.fn(async () => definition);
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });

    await engine.handleFlowInput(privateMessage('answer'), 'answer');

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(fixture.row?.stateJson).toMatchObject({
      currentStepId: 'second',
      history: ['first'],
      promptDelivery: { stepId: 'second', status: 'delivered' }
    });
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ text: expect.stringContaining('Second prompt') })
    }));
  });

  it('expires a session before attempting dynamic definition resolution', async () => {
    const expired = flowSession({ currentStepId: 'first', history: [], data: {} });
    expired.expiresAt = new Date(Date.now() - 1);
    const fixture = flowDbFixture(expired);
    const engine = resolverEngine(fixture.db);
    const resolve = vi.fn(async () => {
      throw new Error('resolver unavailable');
    });
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });

    await expect(engine.handleFlowInput(privateMessage('answer'), 'answer')).resolves.toBeUndefined();

    expect(resolve).not.toHaveBeenCalled();
    expect(fixture.row?.status).toBe(FlowSessionStatus.EXPIRED);
  });

  it('resolves a missing definition while dispatching a durable prompt lock', async () => {
    const locked = lockedChoiceFixture();
    const transport = new IdempotencyCapturingTransport();
    const engine = resolverEngine(locked.db, transport);
    const handler = vi.fn(() => true);
    const resolve = vi.fn(async () => {
      engine.registerPromptHandler(locked.prompt.purpose, handler);
      return locked.definition;
    });
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });
    const lock: FlowPromptLock = {
      flowPromptId: locked.prompt.id,
      purpose: locked.prompt.purpose,
      flowSessionId: locked.session.id,
      stepId: 'choice',
      subjectType: locked.prompt.subjectType,
      subjectId: locked.session.id,
      voterIdentityId: 'identity:owner@c.us',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'option-1', label: 'One', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    };

    await expect(engine.dispatchPromptLock(lock)).resolves.toBe(true);

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledOnce();
    expect(locked.session.stateJson).toMatchObject({
      currentStepId: 'second',
      history: ['choice']
    });
    expect(locked.prompt.status).toBe(FlowPromptStatus.CANCELLED);
  });

  it('proactively resolves active definitions once transport becomes ready', async () => {
    const deliveryKey = 'flow-step:resolver-recovery';
    const fixture = flowDbFixture(flowSession({
      currentStepId: 'first',
      history: [],
      data: {},
      promptDelivery: {
        deliveryKey,
        stepId: 'first',
        status: 'pending',
        updatedAt: '2026-08-03T00:00:00.000Z'
      }
    }));
    const transport = new IdempotencyCapturingTransport();
    const engine = resolverEngine(fixture.db, transport);
    const resolve = vi.fn(async () => definition);
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });

    expect(resolve).not.toHaveBeenCalled();
    engine.markTransportReady();

    await vi.waitFor(() => {
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(transport.idempotencyKeys).toEqual([deliveryKey]);
    });
  });

  it('proactively resolves active definitions when a resolver registers after readiness', async () => {
    const fixture = flowDbFixture(flowSession({
      currentStepId: 'first',
      history: [],
      data: {},
      promptDelivery: {
        deliveryKey: 'flow-step:late-resolver',
        stepId: 'first',
        status: 'pending',
        updatedAt: '2026-08-03T00:00:00.000Z'
      }
    }));
    const engine = resolverEngine(fixture.db);
    const resolve = vi.fn(async () => definition);
    engine.markTransportReady();

    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });

    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  });

  it('paginates transport-ready definition recovery beyond its first batch', async () => {
    const rows = Array.from({ length: 101 }, (_, index) => ({
      ...flowSession({ currentStepId: 'first', history: [], data: {} }),
      id: `flow-session-${String(index).padStart(3, '0')}`,
      flowType: `test.dynamic.${String(index).padStart(3, '0')}`
    }));
    const findMany = vi.fn(async (input: {
      where: { OR?: unknown };
      cursor?: { id: string };
      skip?: number;
      take?: number;
    }) => {
      if (!input.where.OR) {
        return [];
      }
      const cursorIndex = input.cursor
        ? rows.findIndex((row) => row.id === input.cursor?.id) + (input.skip ?? 0)
        : 0;
      return rows.slice(cursorIndex, cursorIndex + (input.take ?? rows.length));
    });
    const db = { flowSession: { findMany } };
    const engine = resolverEngine(db);
    const resolve = vi.fn(async (session: FlowSessionSnapshot) => ({
      ...definition,
      flowType: session.flowType
    }));
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.dynamic.',
      resolve
    });

    engine.markTransportReady();

    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(101));
    const definitionScans = findMany.mock.calls.filter(([input]) => Boolean(input.where.OR));
    expect(definitionScans).toHaveLength(2);
    expect(definitionScans[1]?.[0]).toMatchObject({
      cursor: { id: 'flow-session-099' },
      skip: 1
    });
  });

  it('does not resolve a session owned by another runtime', async () => {
    const fixture = flowDbFixture(flowSession({ currentStepId: 'first', history: [], data: {} }));
    const engine = resolverEngine(fixture.db, new MockTransportAdapter(), 'runtime-2');
    const resolve = vi.fn(async () => definition);
    engine.registerDefinitionResolver({
      ownerId: 'test-owner',
      flowTypePrefix: 'test.prompt-delivery-recovery.',
      resolve
    });

    await expect(engine.ensureDefinitionForSession('flow-session-1')).resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });
});

class IdempotencyCapturingTransport extends MockTransportAdapter {
  readonly idempotencyKeys: Array<string | undefined> = [];
  readonly sendOptions: Array<SendTextOptions | undefined> = [];
  private readonly failingSendNumbers = new Set<number>();
  private sendNumber = 0;

  constructor(private failuresRemaining = 0) {
    super();
  }

  failNextSend(): void {
    this.failuresRemaining += 1;
  }

  failOnSendNumber(sendNumber: number): void {
    this.failingSendNumbers.add(sendNumber);
  }

  override async sendText(
    chatId: string,
    text: string,
    options?: SendTextOptions
  ): Promise<OutboundSendResult> {
    this.sendNumber += 1;
    this.idempotencyKeys.push(options?.idempotencyKey);
    this.sendOptions.push(options);
    const failsByCountdown = this.failuresRemaining > 0;
    const failsByNumber = this.failingSendNumbers.delete(this.sendNumber);
    if (failsByCountdown || failsByNumber) {
      if (failsByCountdown) {
        this.failuresRemaining -= 1;
      }
      throw new Error('transport is not ready');
    }
    return super.sendText(chatId, text, options);
  }
}

function resolverEngine(
  db: unknown,
  transport: MockTransportAdapter = new MockTransportAdapter(),
  runtimeBindingId = 'runtime-1'
): FlowEngine {
  return new FlowEngine(
    transport,
    db as never,
    undefined,
    undefined,
    runtimeBindingId,
    undefined,
    undefined,
    identityAddresses
  );
}

function flowDbFixture(
  initialRow?: ReturnType<typeof flowSession>
) {
  let row = initialRow;
  const db: any = {
    flowSession: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        row = {
          id: 'flow-session-1',
          status: FlowSessionStatus.ACTIVE,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data
        } as ReturnType<typeof flowSession>;
        return row;
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (!row || row.status !== FlowSessionStatus.ACTIVE) {
          return [];
        }
        if ('identityId' in where) {
          return where.identityId === row.identityId ? [row] : [];
        }
        const status = (row.stateJson as FlowState).promptDelivery?.status;
        return status && ['preparing', 'preparation-failed', 'pending', 'dispatching'].includes(status)
          ? [row]
          : [];
      }),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
        row?.id === where.id ? row : null
      )),
      findFirst: vi.fn(async ({ where }: { where: Record<string, any> }) => {
        if (!row) {
          return null;
        }
        if (where.runtimeBindingId && row.runtimeBindingId !== where.runtimeBindingId) {
          return null;
        }
        if (where.identityId && row.identityId !== where.identityId) {
          return null;
        }
        if (
          where.externalIdempotencyKey
          && (row as Record<string, unknown>).externalIdempotencyKey
            !== where.externalIdempotencyKey
        ) {
          return null;
        }
        if (where.status && row.status !== where.status) {
          return null;
        }
        if (
          where.conversationContext
          && row.conversationContext !== where.conversationContext
        ) {
          return null;
        }
        if (where.expiresAt?.gt && row.expiresAt <= where.expiresAt.gt) {
          return null;
        }
        return row;
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (!row) throw new Error('missing flow row');
        row = { ...row, ...data, updatedAt: new Date() };
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: {
        where: { id: string; status: FlowSessionStatus; stateJson?: { equals?: unknown } };
        data: Record<string, unknown>;
      }) => {
        if (
          !row
          || row.id !== where.id
          || row.status !== where.status
          || (where.stateJson?.equals !== undefined
            && !jsonValuesEqual(row.stateJson, where.stateJson.equals))
        ) {
          return { count: 0 };
        }
        row = { ...row, ...data, updatedAt: new Date() };
        return { count: 1 };
      })
    },
    menuOption: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 0 }))
    },
    flowPrompt: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 1 }))
    }
  };
  db.$transaction = async <T>(callback: (transaction: typeof db) => Promise<T>): Promise<T> => {
    const before = row ? structuredClone(row) : undefined;
    try {
      return await callback(db);
    } catch (error) {
      row = before;
      throw error;
    }
  };
  return {
    db,
    get row() {
      return row;
    }
  };
}

function flowSession(state: FlowState) {
  return {
    id: 'flow-session-1',
    runtimeBindingId: 'runtime-1',
    flowType: definition.flowType,
    status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
    chatId: 'owner@c.us',
    originChatId: 'owner@c.us',
    originContext: ChatContext.PRIVATE,
    conversationChatId: 'owner@c.us',
    conversationContext: ChatContext.PRIVATE,
    scopeId: null,
    identityId: 'identity:owner@c.us',
    stateJson: state,
    expiresAt: new Date(Date.now() + 10 * 60_000),
    createdAt: new Date('2026-08-03T00:00:00.000Z'),
    updatedAt: new Date('2026-08-03T00:00:00.000Z')
  };
}

function initialDeliveryState(status: 'pending' | 'delivered'): FlowState {
  const deliveryKey = 'flow-step:initial-evidence';
  const updatedAt = '2026-08-05T10:00:00.000Z';
  return {
    currentStepId: 'first',
    history: [],
    data: {},
    initialPromptDelivery: {
      deliveryKey,
      stepId: 'first',
      status,
      updatedAt
    },
    promptDelivery: {
      deliveryKey,
      stepId: 'first',
      status,
      updatedAt
    }
  };
}

function prefacedChoiceDefinition(): FlowDefinition {
  return {
    ...definition,
    initialStepId: 'choice',
    steps: {
      choice: {
        id: 'choice',
        kind: 'choice',
        prompt: 'Choose one',
        options: [
          { label: 'One', value: 'one' },
          { label: 'Two', value: 'two' }
        ]
      }
    }
  };
}

function lockedChoiceFixture(options: {
  deliveryStatus?: 'dispatching' | 'delivered' | undefined;
  initialStatus?: 'pending' | 'delivered' | undefined;
} = {}) {
  const lockedDefinition: FlowDefinition = {
    ...definition,
    initialStepId: 'choice',
    steps: {
      choice: {
        id: 'choice',
        kind: 'choice',
        prompt: 'Choose',
        options: [{ label: 'One', value: 'one' }],
        nextStepId: 'second'
      },
      second: definition.steps.second!
    }
  };
  const deliveryKey = 'flow-step:locked-choice';
  const updatedAt = '2026-08-03T09:58:00.000Z';
  const deliveryStatus = options.deliveryStatus ?? 'delivered';
  const initialStatus = options.initialStatus ?? 'delivered';
  const session = flowSession({
    currentStepId: 'choice',
    history: [],
    data: {},
    initialPromptDelivery: {
      deliveryKey,
      stepId: 'choice',
      status: initialStatus,
      updatedAt
    },
    promptDelivery: {
      deliveryKey,
      stepId: 'choice',
      status: deliveryStatus,
      updatedAt
    }
  });
  const prompt = {
    id: 'locked-choice-prompt',
    flowSessionId: session.id,
    stepId: 'choice',
    purpose: `flow.${lockedDefinition.flowType}.choice`,
    subjectType: runtimeBoundPromptSubjectType({
      runtimeBindingId: 'runtime-1',
      subjectType: 'FlowSession'
    }),
    subjectId: session.id,
    question: 'Choose',
    optionsJson: [{ id: 'option-1', label: 'One', number: 1 }],
    eligibleVoterIdentityIdsJson: ['identity:owner@c.us'],
    selectionRule: PollSelectionRule.SINGLE,
    minSelections: 1,
    maxSelections: 1,
    status: FlowPromptStatus.LOCKED as FlowPromptStatus,
    expiresAt: session.expiresAt,
    lockedOptionIdsJson: ['option-1'],
    lockedOptionLabelsJson: ['One'],
    lockedByIdentityId: 'identity:owner@c.us',
    lockedByWid: 'owner@c.us',
    lockedAt: new Date('2026-08-03T09:59:00.000Z'),
    deliveryKey,
    deliveryCompletedAt: new Date('2026-08-03T09:58:30.000Z'),
    createdAt: new Date('2026-08-03T09:58:00.000Z')
  };
  const lock: FlowPromptLock = {
    flowPromptId: prompt.id,
    purpose: prompt.purpose,
    flowSessionId: session.id,
    stepId: 'choice',
    subjectType: prompt.subjectType,
    subjectId: session.id,
    voterIdentityId: 'identity:owner@c.us',
    voterWid: 'owner@c.us',
    selectedOptions: [{ id: 'option-1', label: 'One', number: 1 }],
    selectionRule: PollSelectionRule.SINGLE
  };
  const db: any = {
    flowSession: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
        where.id === session.id ? session : null
      )),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(session, data, { updatedAt: new Date() });
        return session;
      }),
      updateMany: vi.fn(async ({ where, data }: {
        where: { id: string; status: FlowSessionStatus; stateJson?: { equals?: unknown } };
        data: Record<string, unknown>;
      }) => {
        if (
          where.id !== session.id
          || where.status !== session.status
          || (where.stateJson?.equals !== undefined
            && !jsonValuesEqual(where.stateJson.equals, session.stateJson))
        ) {
          return { count: 0 };
        }
        Object.assign(session, data, { updatedAt: new Date() });
        return { count: 1 };
      })
    },
    menuOption: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 0 }))
    },
    flowPrompt: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
        where.id === prompt.id ? prompt : null
      )),
      findMany: vi.fn(async ({ where }: { where: any }) => (
        prompt.purpose === where.purpose
        && prompt.status === where.status
        && (where.subjectType === undefined || prompt.subjectType === where.subjectType)
        && (where.lockedOptionIdsJson?.equals === undefined
          || jsonValuesEqual(prompt.lockedOptionIdsJson, where.lockedOptionIdsJson.equals))
          ? [prompt]
          : []
      )),
      updateMany: vi.fn(async ({ where, data }: {
        where: any;
        data: { status: FlowPromptStatus };
      }) => {
        if (
          (where.id !== undefined && where.id !== prompt.id)
          || (where.flowSessionId !== undefined && where.flowSessionId !== prompt.flowSessionId)
          || (where.stepId !== undefined && where.stepId !== prompt.stepId)
          || (where.deliveryKey !== undefined && where.deliveryKey !== prompt.deliveryKey)
          || (where.status !== undefined
            && where.status !== prompt.status
            && !where.status?.in?.includes(prompt.status))
          || (where.deliveryCompletedAt?.not === null && prompt.deliveryCompletedAt === null)
        ) {
          return { count: 0 };
        }
        prompt.status = data.status;
        return { count: 1 };
      })
    }
  };
  db.$transaction = async <T>(operation: (transaction: typeof db) => Promise<T>): Promise<T> => {
    const beforeSession = structuredClone(session);
    const beforePrompt = structuredClone(prompt);
    try {
      return await operation(db);
    } catch (error) {
      Object.assign(session, beforeSession);
      Object.assign(prompt, beforePrompt);
      throw error;
    }
  };
  return { db, definition: lockedDefinition, deliveryKey, lock, prompt, session };
}

function lockedBackChoiceFixture() {
  const fixture = lockedChoiceFixture();
  fixture.session.stateJson = {
    ...(fixture.session.stateJson as FlowState),
    history: ['second'],
    data: { second: 'answered second' },
    navigationStack: [{
      stepId: 'second',
      priorValuePresent: true,
      priorValue: 'prior second'
    }]
  };
  fixture.prompt.optionsJson = [
    {
      id: 'core-flow-control-back',
      label: 'Go back',
      number: 1,
      control: 'back',
      exclusive: true,
      suppressLockNotice: true
    },
    { id: 'option-1', label: 'One', number: 2 }
  ] as unknown as typeof fixture.prompt.optionsJson;
  fixture.prompt.lockedOptionIdsJson = ['core-flow-control-back'];
  fixture.prompt.lockedOptionLabelsJson = ['Go back'];
  fixture.lock.selectedOptions = [{
    id: 'core-flow-control-back',
    label: 'Go back',
    number: 1,
    control: 'back',
    exclusive: true,
    suppressLockNotice: true
  }];
  return fixture;
}

function privateMessage(body: string): NormalizedMessage {
  return {
    id: `message-${body}`,
    chatId: 'owner@c.us',
    authorWid: 'owner@c.us',
    senderWid: 'owner@c.us',
    fromMe: false,
    timestamp: new Date(),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalJsonValue(left)) === JSON.stringify(canonicalJsonValue(right));
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalJsonValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalJsonValue(item)])
    );
  }
  return value;
}
