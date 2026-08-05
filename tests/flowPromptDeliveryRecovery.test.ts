import { ChatContext, FlowPromptStatus, FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlowEngine, type FlowPromptLock } from '../src/adminBot/flows/flowEngine';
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
  t: (key) => key === 'core.flow.expired'
    ? 'The interrupted flow was closed. Start again when ready.'
    : key,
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
        { id: 'option-1', label: 'Option 1' },
        { id: 'option-13', label: 'Option 13' }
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

class IdempotencyCapturingTransport extends MockTransportAdapter {
  readonly idempotencyKeys: Array<string | undefined> = [];

  constructor(private failuresRemaining = 0) {
    super();
  }

  failNextSend(): void {
    this.failuresRemaining += 1;
  }

  override async sendText(
    chatId: string,
    text: string,
    options?: SendTextOptions
  ): Promise<OutboundSendResult> {
    this.idempotencyKeys.push(options?.idempotencyKey);
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error('transport is not ready');
    }
    return super.sendText(chatId, text, options);
  }
}

function flowDbFixture(
  initialRow?: ReturnType<typeof flowSession>
) {
  let row = initialRow;
  const db = {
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
            && JSON.stringify(row.stateJson) !== JSON.stringify(where.stateJson.equals))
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
      updateMany: vi.fn(async () => ({ count: 1 }))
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
    status: FlowSessionStatus.ACTIVE,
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

function lockedChoiceFixture() {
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
  const session = flowSession({ currentStepId: 'choice', history: [], data: {} });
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
    createdAt: new Date('2026-08-03T09:58:00.000Z')
  };
  const db = {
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
            && JSON.stringify(where.stateJson.equals) !== JSON.stringify(session.stateJson))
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
      findMany: vi.fn(async ({ where }: { where: { purpose: string; status: FlowPromptStatus } }) => (
        prompt.purpose === where.purpose && prompt.status === where.status ? [prompt] : []
      )),
      updateMany: vi.fn(async ({ where, data }: {
        where: { id: string; status: FlowPromptStatus };
        data: { status: FlowPromptStatus };
      }) => {
        if (where.id !== prompt.id || where.status !== prompt.status) {
          return { count: 0 };
        }
        prompt.status = data.status;
        return { count: 1 };
      })
    }
  };
  return { db, definition: lockedDefinition, prompt, session };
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
