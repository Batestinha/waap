import { ChatContext, FlowPromptStatus, FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlowEngine, type FlowPromptLock } from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition, FlowState } from '../src/adminBot/flows/flowTypes';
import { parseRuntimeBoundPromptSubjectType, runtimeBoundPromptSubjectType } from '../src/adminBot/flows/runtimeBoundPrompt';
import type {
  NormalizedMessage,
  OutboundSendResult,
  SendPollConfig,
  SendTextOptions
} from '../src/platform/transport/transportTypes';
import { MockTransportAdapter } from './support/mockTransport';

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
      'runtime-1'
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
    const engine = new FlowEngine(transport, fixture.db as never, undefined, undefined, 'runtime-1');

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
    const engine = new FlowEngine(transport, fixture.db as never, undefined, undefined, 'runtime-1');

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
      'runtime-1'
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
    const engine = new FlowEngine(transport, fixture.db as never, undefined, undefined, 'runtime-1');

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
      'runtime-1'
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

  it('acknowledges an already-recorded choice prompt instead of delivering it twice', async () => {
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
    }), {
      id: 'flow-prompt-1',
      messages: [{ chatId: 'owner@c.us', messageKind: 'poll' }]
    });
    const transport = new IdempotencyCapturingTransport();
    const engineAfterRestart = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1'
    );

    engineAfterRestart.register(choiceDefinition);
    engineAfterRestart.markTransportReady();

    await vi.waitFor(() => {
      expect(fixture.row?.stateJson).toMatchObject({
        promptDelivery: { deliveryKey: 'flow-step:choice-key', status: 'delivered' }
      });
    });
    expect(transport.sentMessages).toEqual([]);
  });

  it('discards partial choice mappings before replaying the same stable WhatsApp message ids', async () => {
    const fixture = partialChoiceRecoveryFixture();
    const transport = new StablePromptIdTransport();
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      { record: vi.fn(async () => undefined) },
      undefined,
      'runtime-1'
    );

    engine.register(fixture.definition);
    engine.markTransportReady();

    await vi.waitFor(() => {
      expect(fixture.session.stateJson).toMatchObject({
        promptDelivery: { status: 'delivered', deliveryKey: fixture.deliveryKey }
      });
      expect(fixture.discardedPromptIds).toEqual(['partial-prompt']);
      expect(fixture.messageIds).toEqual([
        `${fixture.deliveryKey}:poll:0`,
        `${fixture.deliveryKey}:poll:1`
      ]);
    });
    expect(transport.pollDeliveryKeys).toEqual([
      `${fixture.deliveryKey}:poll:0`,
      `${fixture.deliveryKey}:poll:1`
    ]);
  });

  it('uses restart-safe text presentation for a private choice that can fall back to its origin group', async () => {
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
    const engine = new FlowEngine(transport, fixture.db as never, undefined, undefined, 'runtime-1');
    const promptChoice = vi.spyOn(engine, 'promptChoice').mockResolvedValue({
      flowPromptId: 'flow-prompt-1',
      messageIds: ['message-1'],
      hasPollMessages: false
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
      presentation: 'text',
      privateDeliveryFallback: {
        chatId: 'origin@g.us',
        mentionedWids: ['owner@c.us'],
        quotedMessageId: 'message-/start'
      },
      questionSendOptions: { idempotencyKey: persistedDeliveryKey }
    }), transport);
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
    const engine = new FlowEngine(transport, locked.db as never, undefined, undefined, 'runtime-1');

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
      'runtime-2'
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

class StablePromptIdTransport extends MockTransportAdapter {
  readonly pollDeliveryKeys: Array<string | undefined> = [];

  override async sendPoll(
    chatId: string,
    question: string,
    options: string[],
    config?: SendPollConfig
  ): Promise<OutboundSendResult> {
    this.pollDeliveryKeys.push(config?.idempotencyKey);
    await super.sendPoll(chatId, question, options, config);
    return config?.idempotencyKey ? { messageId: config.idempotencyKey } : {};
  }
}

function flowDbFixture(
  initialRow?: ReturnType<typeof flowSession>,
  existingPrompt?: { id: string; messages: Array<{ chatId: string; messageKind: string }> }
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
        if ('OR' in where) {
          return [row];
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
      findFirst: vi.fn(async () => existingPrompt ?? null),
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
    identityId: 'owner@c.us',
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
    eligibleVoterWidsJson: ['owner@c.us'],
    selectionRule: PollSelectionRule.SINGLE,
    minSelections: 1,
    maxSelections: 1,
    status: FlowPromptStatus.LOCKED as FlowPromptStatus,
    expiresAt: session.expiresAt,
    lockedOptionIdsJson: ['option-1'],
    lockedOptionLabelsJson: ['One'],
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

function partialChoiceRecoveryFixture() {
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
  const session = flowSession({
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
  });
  const firstMessageId = `${deliveryKey}:poll:0`;
  const messageIds = [firstMessageId];
  let partialPrompt: {
    id: string;
    status: FlowPromptStatus;
    messages: Array<{ chatId: string; messageKind: string }>;
  } | undefined = {
    id: 'partial-prompt',
    status: FlowPromptStatus.OPEN,
    messages: [{ chatId: 'owner@c.us', messageKind: 'poll' }]
  };
  const discardedPromptIds: string[] = [];
  let promptSequence = 1;
  const db = {
    flowSession: {
      findMany: vi.fn(async () => [session]),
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
      findFirst: vi.fn(async () => partialPrompt ?? null),
      deleteMany: vi.fn(async ({ where }: { where: { id: string; status: FlowPromptStatus } }) => {
        if (!partialPrompt || partialPrompt.id !== where.id || partialPrompt.status !== where.status) {
          return { count: 0 };
        }
        discardedPromptIds.push(partialPrompt.id);
        partialPrompt = undefined;
        messageIds.splice(0, messageIds.length);
        return { count: 1 };
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: `replayed-prompt-${promptSequence++}`,
        status: FlowPromptStatus.OPEN,
        createdAt: new Date(),
        expiresAt: null,
        lockedByWid: null,
        lockedAt: null,
        lockedOptionIdsJson: null,
        lockedOptionLabelsJson: null,
        ...data
      })),
      findMany: vi.fn(async () => [])
    },
    flowPromptMessage: {
      create: vi.fn(async ({ data }: { data: { pollWaMsgId: string } }) => {
        if (messageIds.includes(data.pollWaMsgId)) {
          throw new Error(`duplicate flow prompt message id: ${data.pollWaMsgId}`);
        }
        messageIds.push(data.pollWaMsgId);
        return { id: `mapping-${messageIds.length}`, createdAt: new Date(), ...data };
      })
    }
  };
  return {
    db,
    definition: choiceDefinition,
    deliveryKey,
    discardedPromptIds,
    messageIds,
    session
  };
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
