import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlowSessionStatus } from '@prisma/client';
import { FlowEngine, resolveFlowStepInput } from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition, FlowState } from '../src/adminBot/flows/flowTypes';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { IdentityAddressTestDouble, testMessageActor } from './identityAddressTestDouble';

const t = (key: string, params?: Record<string, unknown>) => {
  if (key === 'core.flow.startHelp') return 'To leave this guided setup before it finishes, send /cancel.';
  if (key === 'core.flow.cancelled') return 'Flow cancelled.';
  if (key === 'core.flow.expired') return 'Flow expired localized.';
  if (key === 'core.flow.definitionMissing') return 'Flow definition missing localized.';
  if (key === 'core.flow.alreadyAtFirstStep') return 'Already at the first step.';
  if (key === 'core.flow.textHelp') return 'Reply with your answer, /cancel, or /stop.';
  if (key === 'core.flow.confirmHelp') return 'Reply CONFIRM, /cancel, or /stop.';
  if (key === 'core.flow.choice.instruction.poll') return 'Vote for one option in the poll above. Your first valid choice is final. You can also reply with the option number.';
  if (key === 'core.flow.choice.instruction.single.group') return `Reply to this message with one number, for example ${params?.example}.`;
  if (key === 'core.flow.choice.instruction.multiple.private') return `Send between ${params?.min} and ${params?.max} numbers in one message, for example ${params?.example}.`;
  if (key === 'core.flow.choice.unrecognized') return 'I did not recognize that choice.';
  if (key === 'core.flow.choice.ambiguousLabel') return 'More than one option has that label. Use the option number instead.';
  if (key === 'core.flow.unknownNextStep') return `Unknown next step ${params?.stepId}.`;
  if (key === 'core.flow.choice.outOfRange') return `Out-of-range choice(s): ${params?.choices}.`;
  if (key === 'core.flow.choice.minSelections') return `Select at least ${params?.count} option(s).`;
  if (key === 'core.flow.choice.maxSelections') return `Select at most ${params?.count} option(s).`;
  if (key === 'core.flow.choice.noneProvided') return 'No choice provided.';
  return key;
};

const definition: FlowDefinition = {
  flowType: 'test.flow',
  t,
  initialStepId: 'menu',
  context: 'either',
  timeoutMinutes: 10,
  steps: {
    menu: {
      id: 'menu',
      kind: 'choice',
      prompt: 'Choose:',
      options: [
        { label: 'A', value: 'a' },
        { label: 'B', value: 'b' }
      ],
      nextStepId: 'confirm'
    },
    confirm: {
      id: 'confirm',
      kind: 'confirmation',
      prompt: 'Confirm?'
    }
  }
};

const state: FlowState = { currentStepId: 'menu', history: [], data: {} };

afterEach(() => {
  vi.useRealTimers();
});

describe('flow step resolution', () => {
  it('resolves menu choices and advances', () => {
    const result = resolveFlowStepInput(definition, state, '1');
    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('confirm');
      expect(result.state.data.menu).toEqual(['a']);
    }
  });

  it('handles confirmation completion', () => {
    const result = resolveFlowStepInput(definition, { currentStepId: 'confirm', history: ['menu'], data: {} }, 'CONFIRM');
    expect(result.status).toBe('complete');
  });

  it('supports slash cancel controls only', () => {
    expect(resolveFlowStepInput(definition, { currentStepId: 'confirm', history: ['menu'], data: {} }, 'back').status).toBe('error');
    expect(resolveFlowStepInput(definition, state, '/cancel').status).toBe('cancelled');
    expect(resolveFlowStepInput(definition, state, '/stop').status).toBe('cancelled');
    expect(resolveFlowStepInput(definition, state, 'cancel').status).toBe('error');
  });

  it('branches choice steps by selected value', () => {
    const result = resolveFlowStepInput({
      ...definition,
      steps: {
        menu: {
          ...definition.steps.menu!,
          nextStepId: 'confirm',
          nextStepIdByValue: { b: 'skip' }
        },
        confirm: definition.steps.confirm!,
        skip: {
          id: 'skip',
          kind: 'text',
          prompt: 'Skipped'
        }
      }
    }, state, '2');

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('skip');
      expect(result.state.data.menu).toEqual(['b']);
    }
  });

  it('resolves state-derived choice options', () => {
    const dynamicDefinition: FlowDefinition = {
      ...definition,
      steps: {
        menu: {
          id: 'menu',
          kind: 'choice',
          prompt: 'Choose:',
          optionsForState: (current) => (
            Array.isArray(current.data.targets) ? current.data.targets : []
          ).map((target) => {
            const row = target as { id: string; label: string };
            return { label: row.label, value: row.id };
          })
        }
      }
    };
    const dynamicState: FlowState = {
      currentStepId: 'menu',
      history: [],
      data: {
        targets: [
          { id: 'scope-a', label: 'Community A' },
          { id: 'scope-b', label: 'Community B' }
        ]
      }
    };

    expect(resolveFlowStepInput(dynamicDefinition, dynamicState, '2')).toMatchObject({
      status: 'complete',
      state: {
        data: {
          menu: ['scope-b']
        }
      }
    });
  });

  it('lets text steps normalize input before advancing', () => {
    const result = resolveFlowStepInput({
      ...definition,
      initialStepId: 'text',
      steps: {
        text: {
          id: 'text',
          kind: 'text',
          prompt: 'Text',
          nextStepId: 'confirm',
          resolveInput: ({ input }) => input === 'bad'
            ? { status: 'error', reply: 'Try again.' }
            : { status: 'use-value', value: input.toUpperCase() }
        },
        confirm: definition.steps.confirm!
      }
    }, { currentStepId: 'text', history: [], data: {} }, 'ok');

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('confirm');
      expect(result.state.data.text).toBe('OK');
    }
    expect(resolveFlowStepInput({
      ...definition,
      initialStepId: 'text',
      steps: {
        text: {
          id: 'text',
          kind: 'text',
          prompt: 'Text',
          resolveInput: () => ({ status: 'error', reply: 'Try again.' })
        }
      }
    }, { currentStepId: 'text', history: [], data: {} }, 'bad')).toMatchObject({
      status: 'error',
      reply: 'Try again.'
    });
  });

  it('presents a private multi-choice FlowEngine step as submitted numbered text', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const choiceDefinition: FlowDefinition = {
      ...definition,
      steps: {
        menu: {
          ...definition.steps.menu!,
          options: [
            { label: 'A', value: 'a' },
            { label: 'B', value: 'b' },
            { label: 'C', value: 'c' }
          ],
          minSelections: 1,
          maxSelections: 2
        }
      }
    };

    await fixture.engine.startFlow({
      definition: choiceDefinition,
      message: message('/choose')
    });

    expect(fixture.transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: 'To leave this guided setup before it finishes, send /cancel.' }
      },
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: 'Choose:' }
      },
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: '*1*) A\n*2*) B\n*3*) C\n\nSend between 1 and 2 numbers in one message, for example 1 2.' }
      }
    ]);
    expect(fixture.transport.sentMessages.some((sent) => sent.kind === 'poll')).toBe(false);
  });

  it('presents a group FlowEngine choice as numbered text regardless of its one eligible voter', async () => {
    const fixture = createChoiceFlowEngineFixture();

    await fixture.engine.startFlow({
      definition,
      message: message('/choose', {
        chatId: 'group@g.us',
        authorWid: 'owner@c.us',
        senderWid: 'owner@c.us',
        context: 'group'
      })
    });

    expect(fixture.transport.sentMessages).toMatchObject([
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: { text: 'To leave this guided setup before it finishes, send /cancel.' }
      },
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: { text: 'Choose:' }
      },
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: { text: '*1*) A\n*2*) B\n\nReply to this message with one number, for example 2.' }
      }
    ]);
    expect(fixture.transport.sentMessages.some((sent) => sent.kind === 'poll')).toBe(false);

    await expect(fixture.engine.observeQuotedReply({
      quotedMessageId: mockMessageId('group@g.us', 'mock-text-2'),
      voterWid: 'participant@c.us',
      body: '1',
      transport: fixture.transport
    })).resolves.toEqual({
      handled: true,
      locked: false,
      reason: 'ineligible_voter'
    });
  });

  it('applies the same private-poll policy to direct promptChoice calls', async () => {
    const fixture = createChoiceFlowEngineFixture();

    await fixture.engine.promptChoice({
      purpose: 'test.direct-choice',
      question: 'Choose directly:',
      options: ['A', 'B'],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    });

    expect(fixture.transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: 'Choose directly:',
          options: ['1) A', '2) B']
        }
      },
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: {
          text: 'Vote for one option in the poll above. Your first valid choice is final. You can also reply with the option number.'
        }
      }
    ]);
  });

  it('uses the requested initial translator without replacing the registered definition', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const initialT = (key: string) => key === 'core.flow.startHelp'
      ? 'Para sair deste fluxo, envia /cancel.'
      : key;

    await fixture.engine.startFlow({
      definition,
      initialPromptTranslator: initialT,
      message: message('/choose'),
      scopeId: 'scope-pt'
    });

    expect(fixture.transport.sentMessages[0]).toMatchObject({
      chatId: 'owner@c.us',
      kind: 'text',
      payload: { text: 'Para sair deste fluxo, envia /cancel.' }
    });
    expect(fixture.transport.sentMessages).toContainEqual(expect.objectContaining({
      kind: 'poll',
      payload: expect.objectContaining({ question: 'Choose:' })
    }));
  });

  it('does not repeat start guidance when a later step is a choice', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const laterChoiceDefinition: FlowDefinition = {
      ...definition,
      initialStepId: 'confirm',
      steps: {
        confirm: {
          id: 'confirm',
          kind: 'confirmation',
          prompt: 'Confirm?',
          nextStepId: 'menu'
        },
        menu: definition.steps.menu!
      }
    };

    await fixture.engine.startFlow({
      definition: laterChoiceDefinition,
      message: message('/choose')
    });
    await fixture.engine.handleFlowInput(message('CONFIRM'), 'CONFIRM');

    const sentTexts = fixture.transport.sentMessages
      .filter((sent) => sent.kind === 'text')
      .map((sent) => (sent.payload as { text: string }).text);
    expect(sentTexts.filter((text) => text.includes('guided setup'))).toHaveLength(0);
    expect(sentTexts.filter((text) => text.includes('/cancel'))).toHaveLength(1);
  });

  it('keeps cancellation guidance exactly once on text and confirmation starts', async () => {
    for (const [kind, expectedHelp] of [
      ['text', 'Reply with your answer, /cancel, or /stop.'],
      ['confirmation', 'Reply CONFIRM, /cancel, or /stop.']
    ] as const) {
      const fixture = createChoiceFlowEngineFixture();
      await fixture.engine.startFlow({
        definition: {
          ...definition,
          flowType: `test.${kind}-start`,
          initialStepId: 'start',
          steps: {
            start: { id: 'start', kind, prompt: 'Answer:' }
          }
        },
        message: message('/start')
      });

      const sentTexts = fixture.transport.sentMessages
        .filter((sent) => sent.kind === 'text')
        .map((sent) => (sent.payload as { text: string }).text);
      expect(sentTexts).toEqual([`Answer:\n\n${expectedHelp}`]);
      expect(sentTexts[0]?.match(/\/cancel/g)).toHaveLength(1);
    }
  });

  it('consumes expired active sessions and sends the catalog expiry text', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    };
    const db = {
      flowSession: {
        findMany: async () => [session],
        update: async () => ({ ...session, status: FlowSessionStatus.EXPIRED })
      },
      flowPrompt: {
        updateMany: async () => ({ count: 1 })
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    engine.register(definition);

    await expect(engine.hasActiveFlow(message('Sintra'))).resolves.toBe(true);
    await engine.handleFlowInput(message('Sintra'), 'Sintra');

    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@c.us',
      payload: expect.objectContaining({ text: 'Flow expired localized.' })
    }));
  });

  it.each(['/cancel', '/stop'] as const)('atomically cancels prompts and renders %s with the session scoped translator', async (control) => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      scopeId: 'scope-pt',
      stateJson: state,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const cancelPrompts = vi.fn(async () => ({ count: 3 }));
    const cancelSession = vi.fn(async ({ where, data }: { where: any; data: any }) => {
      if (
        session.status !== where.status
        || (where.stateJson?.equals !== undefined
          && JSON.stringify(session.stateJson) !== JSON.stringify(where.stateJson.equals))
      ) {
        return { count: 0 };
      }
      Object.assign(session, data);
      return { count: 1 };
    });
    const db: any = {
      flowSession: {
        findMany: async () => [session],
        updateMany: cancelSession
      },
      flowPrompt: { updateMany: cancelPrompts }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db));
    const pt = (key: string) => key === 'core.flow.cancelled' ? 'Fluxo cancelado.' : key;
    const resolveSessionTranslator = vi.fn(async () => pt);
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      resolveSessionTranslator,
      new IdentityAddressTestDouble()
    );
    engine.register(definition);

    await engine.handleFlowInput(message(control), control);

    expect(resolveSessionTranslator).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ id: 'flow-session-1', scopeId: 'scope-pt' })
    }));
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@c.us',
      payload: expect.objectContaining({ text: 'Fluxo cancelado.' })
    }));
    expect(session.status).toBe(FlowSessionStatus.CANCELLED);
    expect(cancelSession).toHaveBeenCalledWith({
      where: {
        id: 'flow-session-1',
        runtimeBindingId: 'runtime-1',
        status: FlowSessionStatus.ACTIVE
      },
      data: { status: FlowSessionStatus.CANCELLED }
    });
    expect(cancelPrompts).toHaveBeenCalledWith({
      where: {
        flowSessionId: 'flow-session-1',
        status: { in: ['PENDING_DELIVERY', 'OPEN', 'LOCKED'] }
      },
      data: { status: 'CANCELLED' }
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('uses the same atomic cancellation operation from cancelActiveFlow', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const promptStatuses = ['PENDING_DELIVERY', 'OPEN', 'LOCKED', 'EXPIRED'];
    const cancelSession = vi.fn(async ({ where, data }: { where: any; data: any }) => {
      if (
        session.id !== where.id
        || session.runtimeBindingId !== where.runtimeBindingId
        || session.status !== where.status
        || (where.stateJson?.equals !== undefined
          && JSON.stringify(session.stateJson) !== JSON.stringify(where.stateJson.equals))
      ) {
        return { count: 0 };
      }
      Object.assign(session, data);
      return { count: 1 };
    });
    const db: any = {
      flowSession: {
        findMany: vi.fn(async () => [session]),
        updateMany: cancelSession
      },
      flowPrompt: {
        updateMany: vi.fn(async ({ where, data }: { where: any; data: any }) => {
          for (let index = 0; index < promptStatuses.length; index += 1) {
            if (where.status.in.includes(promptStatuses[index])) {
              promptStatuses[index] = data.status;
            }
          }
          return { count: 3 };
        })
      }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db));
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    await expect(engine.cancelActiveFlow(message('/cancel'))).resolves.toMatchObject({
      id: 'flow-session-1',
      status: FlowSessionStatus.CANCELLED
    });

    expect(promptStatuses).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED', 'EXPIRED']);
    expect(cancelSession).toHaveBeenCalledWith({
      where: {
        id: 'flow-session-1',
        runtimeBindingId: 'runtime-1',
        status: FlowSessionStatus.ACTIVE
      },
      data: { status: FlowSessionStatus.CANCELLED }
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('rolls back the session cancellation when prompt cancellation fails', async () => {
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const db: any = {
      flowSession: {
        findMany: vi.fn(async () => [session]),
        updateMany: vi.fn(async ({ where, data }: { where: any; data: any }) => {
          if (
            session.id !== where.id
            || session.runtimeBindingId !== where.runtimeBindingId
            || session.status !== where.status
          ) {
            return { count: 0 };
          }
          Object.assign(session, data);
          return { count: 1 };
        })
      },
      flowPrompt: {
        updateMany: vi.fn(async () => {
          throw new Error('prompt cancellation failed');
        })
      }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => {
      const before = structuredClone(session);
      try {
        return await operation(db);
      } catch (error) {
        Object.assign(session, before);
        throw error;
      }
    });
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    await expect(engine.cancelActiveFlow(message('/cancel')))
      .rejects.toThrow('prompt cancellation failed');

    expect(session.status).toBe(FlowSessionStatus.ACTIVE);
  });

  it.each([
    { input: 'CONFIRM', expectedStatus: 'continue' },
    { input: 'not-confirmed', expectedStatus: 'error' }
  ])('does not apply a stale $expectedStatus resolution after concurrent cancellation', async ({ input }) => {
    const transport = new MockTransportAdapter();
    const currentState: FlowState = {
      currentStepId: 'confirm',
      history: [],
      data: {}
    };
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: currentState,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const replaceMenuOptions = vi.fn(async () => ({ count: 0 }));
    const db = {
      flowSession: {
        findMany: vi.fn(async () => [session]),
        updateMany: vi.fn(async () => {
          session.status = FlowSessionStatus.CANCELLED;
          return { count: 0 };
        })
      },
      menuOption: {
        deleteMany: replaceMenuOptions,
        createMany: vi.fn(async () => ({ count: 0 }))
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    engine.register({
      ...definition,
      initialStepId: 'confirm',
      steps: {
        confirm: {
          id: 'confirm',
          kind: 'confirmation',
          prompt: 'Confirm?',
          nextStepId: 'menu'
        },
        menu: definition.steps.menu!
      }
    });

    await engine.handleFlowInput(message(input), input);

    expect(session.status).toBe(FlowSessionStatus.CANCELLED);
    expect(replaceMenuOptions).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([]);
  });

  it('does not send an error reply when cancellation wins after the error state CAS', async () => {
    const transport = new MockTransportAdapter();
    const currentState: FlowState = {
      currentStepId: 'confirm',
      history: [],
      data: {}
    };
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: currentState,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    let releaseExpirySchedule: (() => void) | undefined;
    const expiryScheduleGate = new Promise<void>((resolve) => {
      releaseExpirySchedule = resolve;
    });
    const queue = {
      add: vi.fn(async () => expiryScheduleGate)
    };
    const cancelPrompts = vi.fn(async () => ({ count: 0 }));
    const updateMany = vi.fn(async ({ where, data }: { where: any; data: any }) => {
      if (
        session.id !== where.id
        || session.runtimeBindingId !== where.runtimeBindingId
        || session.status !== where.status
        || (where.stateJson?.equals !== undefined
          && JSON.stringify(session.stateJson) !== JSON.stringify(where.stateJson.equals))
      ) {
        return { count: 0 };
      }
      Object.assign(session, data);
      return { count: 1 };
    });
    const db: any = {
      flowSession: {
        findMany: vi.fn(async () => session.status === FlowSessionStatus.ACTIVE ? [session] : []),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
          session.id === where.id ? session : null
        )),
        updateMany
      },
      flowPrompt: { updateMany: cancelPrompts }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db));
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      queue as never,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    engine.register({
      ...definition,
      initialStepId: 'confirm',
      steps: {
        confirm: {
          id: 'confirm',
          kind: 'confirmation',
          prompt: 'Confirm?'
        }
      }
    });

    const handling = engine.handleFlowInput(message('not-confirmed'), 'not-confirmed');
    await vi.waitFor(() => expect(queue.add).toHaveBeenCalledTimes(1));
    await expect(engine.cancelActiveFlow(message('/cancel'))).resolves.toMatchObject({
      status: FlowSessionStatus.CANCELLED
    });
    releaseExpirySchedule?.();
    await handling;

    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(cancelPrompts).toHaveBeenCalledTimes(1);
    expect(transport.sentMessages).toEqual([]);
  });

  it('schedules a flow session expiration job when starting a flow', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T12:00:00.000Z'));
    const transport = new MockTransportAdapter();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const textDefinition: FlowDefinition = {
      flowType: 'test.text-flow',
      t,
      initialStepId: 'place',
      context: 'either',
      timeoutMinutes: 10,
      steps: {
        place: {
          id: 'place',
          kind: 'text',
          prompt: 'Where?'
        }
      }
    };
    let session: any;
    const db = {
      flowSession: {
        create: async ({ data }: { data: any }) => {
          session = {
            id: 'flow-session-1',
            status: FlowSessionStatus.ACTIVE,
            ...data
          };
          return session;
        },
        findUnique: async ({ where }: { where: { id: string } }) => (
          session?.id === where.id ? session : null
        ),
        update: async ({ data }: { data: any }) => {
          Object.assign(session, data);
          return session;
        }
      },
      menuOption: {
        deleteMany: async () => ({}),
        createMany: async () => ({ count: 0 })
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      queue as never,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    await engine.startFlow({
      definition: textDefinition,
      message: message('/start')
    });

    expect(queue.add).toHaveBeenCalledWith(
      'flowSession.expire',
      { type: 'flowSession.expire', payload: { flowSessionId: 'flow-session-1' } },
      expect.objectContaining({
        delay: 600_000,
        jobId: 'flowSession.expire%3Aflow-session-1%3A1783426200000'
      })
    );
  });

  it('expires due sessions from scheduled jobs and sends the expiry notice', async () => {
    const transport = new MockTransportAdapter();
    const updates: unknown[] = [];
    const expirePrompts = vi.fn().mockResolvedValue({ count: 1 });
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    };
    const db = {
      flowSession: {
        findUnique: async () => session,
        update: async (args: { data: unknown }) => {
          updates.push(args.data);
          return session;
        }
      },
      flowPrompt: {
        updateMany: expirePrompts
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    engine.register(definition);

    await expect(engine.expireSessionIfDue('flow-session-1', {
      now: new Date('2026-07-07T12:31:00.000Z')
    })).resolves.toEqual({
      status: 'expired',
      flowSessionId: 'flow-session-1'
    });

    expect(updates).toContainEqual({ status: FlowSessionStatus.EXPIRED });
    expect(expirePrompts).toHaveBeenCalledWith({
      where: {
        flowSessionId: 'flow-session-1',
        status: { in: ['PENDING_DELIVERY', 'OPEN'] }
      },
      data: { status: 'EXPIRED' }
    });
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@c.us',
      payload: expect.objectContaining({ text: 'Flow expired localized.' })
    }));
  });

  it('reschedules stale expiration jobs when the session timeout was refreshed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T12:05:00.000Z'));
    const transport = new MockTransportAdapter();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date('2026-07-07T12:10:00.000Z')
    };
    const db = {
      flowSession: {
        findUnique: async () => session,
        update: async () => {
          throw new Error('stale expiration job should not update the session');
        }
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      queue as never,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    await expect(engine.expireSessionIfDue('flow-session-1', {
      now: new Date('2026-07-07T12:05:00.000Z')
    })).resolves.toEqual({
      status: 'deferred',
      flowSessionId: 'flow-session-1',
      expiresAt: session.expiresAt
    });

    expect(transport.sentMessages).toEqual([]);
    expect(queue.add).toHaveBeenCalledWith(
      'flowSession.expire',
      { type: 'flowSession.expire', payload: { flowSessionId: 'flow-session-1' } },
      expect.objectContaining({
        delay: 300_000,
        jobId: 'flowSession.expire%3Aflow-session-1%3A1783426200000'
      })
    );
  });

  it('matches private sessions across actor aliases', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    let whereClause: unknown;
    const db = {
      flowSession: {
        findMany: async (args: { where: unknown }) => {
          whereClause = args.where;
          return [session];
        },
        updateMany: async ({ data }: { data: unknown }) => {
          Object.assign(session, data);
          return { count: 1 };
        }
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble([
        { wid: 'owner@lid', aliases: ['owner@lid', 'owner@c.us'], deliveryChatId: 'owner@lid' }
      ])
    );
    engine.register(definition);
    const aliasMessage = message('Sintra', {
      chatId: 'owner@lid',
      senderWid: 'owner@lid'
    });

    await expect(engine.hasActiveFlow(aliasMessage, {
      actor: testMessageActor('owner@lid', ['owner@lid', 'owner@c.us'], {
        deliveryChatId: 'owner@lid'
      })
    })).resolves.toBe(true);
    await engine.handleFlowInput(aliasMessage, 'Sintra', {
      actor: testMessageActor('owner@lid', ['owner@lid', 'owner@c.us'], {
        deliveryChatId: 'owner@lid'
      })
    });

    expect(JSON.stringify(whereClause)).toContain('owner@c.us');
    expect(transport.sentMessages).not.toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ text: 'Flow expired localized.' })
    }));
  });

  it('uses the provided translator for expired orphaned sessions', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      flowType: 'missing.definition',
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@lid',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    };
    const db = {
      flowSession: {
        findMany: async () => [session],
        update: async () => ({ ...session, status: FlowSessionStatus.EXPIRED })
      },
      flowPrompt: {
        updateMany: async () => ({ count: 1 })
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble([
        { wid: 'owner@lid', aliases: ['owner@lid', 'owner@c.us'], deliveryChatId: 'owner@lid' }
      ])
    );
    const pt = (key: string) => key === 'core.flow.expired' ? 'Fluxo expirado traduzido.' : key;

    await engine.handleFlowInput(message('Sintra', {
      chatId: 'owner@lid',
      senderWid: 'owner@lid'
    }), 'Sintra', { t: pt });

    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@lid',
      payload: expect.objectContaining({ text: 'Fluxo expirado traduzido.' })
    }));
  });

  it('moves a private flow session into the fallback group after fallback delivery', async () => {
    class FallbackTransport extends MockTransportAdapter {
      override async sendText(...args: Parameters<MockTransportAdapter['sendText']>): ReturnType<MockTransportAdapter['sendText']> {
        const [chatId, text, options] = args;
        await super.sendText(chatId, text, options);
        if (!chatId.endsWith('@g.us') && options?.privateDeliveryFallback) {
          return Promise.resolve({
            messageId: 'fallback-message-1',
            deliveryChatId: options.privateDeliveryFallback.chatId,
            privateDeliveryFallback: {
              ...options.privateDeliveryFallback,
              reason: 'private refused'
            }
          });
        }
        return Promise.resolve({ messageId: 'message-1' });
      }
    }
    const transport = new FallbackTransport();
    const updates: unknown[] = [];
    const textDefinition: FlowDefinition = {
      flowType: 'test.private-fallback',
      t,
      initialStepId: 'place',
      context: 'either',
      timeoutMinutes: 10,
      steps: {
        place: {
          id: 'place',
          kind: 'text',
          prompt: 'Where?'
        }
      }
    };
    let session: any;
    const db = {
      flowSession: {
        create: async ({ data }: { data: any }) => {
          session = {
            id: 'flow-session-1',
            status: FlowSessionStatus.ACTIVE,
            ...data
          };
          return session;
        },
        findUnique: async ({ where }: { where: { id: string } }) => (
          session?.id === where.id ? session : null
        ),
        update: async (args: { data: any }) => {
          updates.push(args.data);
          Object.assign(session, args.data);
          return session;
        }
      },
      menuOption: {
        deleteMany: async () => ({}),
        createMany: async () => ({ count: 0 })
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    const result = await engine.startFlow({
      definition: textDefinition,
      message: message('/event', {
        chatId: '118000720031768@lid',
        senderWid: '118000720031768@lid'
      }),
      conversationChatId: '118000720031768@lid',
      conversationContext: 'private',
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351928338869@c.us'],
        quotedMessageId: 'message-1'
      }
    });

    expect(result).toMatchObject({
      flowSessionId: 'flow-session-1',
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351928338869@c.us'],
        quotedMessageId: 'message-1',
        reason: 'private refused'
      }
    });
    expect(updates).toContainEqual(expect.objectContaining({
      chatId: 'group@g.us',
      conversationChatId: 'group@g.us',
      conversationContext: 'GROUP'
    }));
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: '118000720031768@lid',
      payload: expect.objectContaining({
        options: expect.objectContaining({
          privateDeliveryFallback: {
            chatId: 'group@g.us',
            mentionedWids: ['351928338869@c.us'],
            quotedMessageId: 'message-1'
          }
        })
      })
    }));
  });
});

function message(body: string, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'owner@c.us',
    authorWid: 'owner@c.us',
    senderWid: 'owner@c.us',
    fromMe: false,
    timestamp: new Date('2026-07-07T12:31:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private',
    ...overrides
  };
}

function createChoiceFlowEngineFixture() {
  const transport = new MockTransportAdapter();
  const flowPrompts: any[] = [];
  const flowPromptMessages: any[] = [];
  let session: any;
  const db: any = {
    flowSession: {
      create: async ({ data }: { data: any }) => {
        session = {
          id: 'flow-session-1',
          status: FlowSessionStatus.ACTIVE,
          ...data
        };
        return session;
      },
      findMany: async () => session ? [session] : [],
      findUnique: async ({ where }: { where: { id: string } }) => (
        session?.id === where.id ? session : null
      ),
      update: async ({ data }: { data: any }) => {
        Object.assign(session, data);
        return session;
      },
      updateMany: async ({ where, data }: { where: any; data: any }) => {
        const expectedState = where.stateJson?.equals;
        const matches = session
          && (where.id === undefined || session.id === where.id)
          && (where.runtimeBindingId === undefined || session.runtimeBindingId === where.runtimeBindingId)
          && (where.status === undefined || session.status === where.status)
          && (expectedState === undefined || JSON.stringify(session.stateJson) === JSON.stringify(expectedState));
        if (!matches) {
          return { count: 0 };
        }
        Object.assign(session, data);
        return { count: 1 };
      }
    },
    menuOption: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 })
    },
    flowPrompt: {
      findUnique: async ({ where, include }: {
        where: { id?: string; deliveryKey?: string };
        include?: { messages?: boolean };
      }) => {
        const row = flowPrompts.find((candidate) => (
          (where.id !== undefined && candidate.id === where.id)
          || (where.deliveryKey !== undefined && candidate.deliveryKey === where.deliveryKey)
        ));
        if (!row) {
          return null;
        }
        return {
          ...row,
          ...(include?.messages
            ? { messages: flowPromptMessages.filter((message) => message.flowPromptId === row.id) }
            : {})
        };
      },
      create: async ({ data }: { data: any }) => {
        const row = {
          id: `flow-prompt-${flowPrompts.length + 1}`,
          status: 'PENDING_DELIVERY',
          createdAt: new Date('2026-07-27T12:00:00.000Z'),
          updatedAt: new Date('2026-07-27T12:00:00.000Z'),
          expiresAt: null,
          lockedByWid: null,
          lockedAt: null,
          lockedOptionIdsJson: null,
          lockedOptionLabelsJson: null,
          deliveryCompletedAt: null,
          deliveryFailedAt: null,
          deliveryLastError: null,
          deliveryLastOutcome: null,
          ...data
        };
        flowPrompts.push(row);
        return { ...row, messages: [] };
      },
      update: async ({ where, data }: { where: { id: string }; data: any }) => {
        const row = flowPrompts.find((candidate) => candidate.id === where.id);
        if (!row) {
          throw new Error(`Unknown flow prompt ${where.id}`);
        }
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
      updateMany: async ({ where, data }: { where: any; data: any }) => {
        const rows = flowPrompts.filter((candidate) => (
          (where.id === undefined || candidate.id === where.id)
          && (where.flowSessionId === undefined || candidate.flowSessionId === where.flowSessionId)
          && (where.status === undefined
            || candidate.status === where.status
            || where.status?.in?.includes(candidate.status))
          && (where.deliveryRoute === undefined || candidate.deliveryRoute === where.deliveryRoute)
          && (where.deliveryCompletedAt === undefined || candidate.deliveryCompletedAt === where.deliveryCompletedAt)
        ));
        rows.forEach((row) => Object.assign(row, data, { updatedAt: new Date() }));
        return { count: rows.length };
      }
    },
    flowPromptMessage: {
      create: async ({ data }: { data: any }) => {
        const row = {
          id: `flow-prompt-message-${flowPromptMessages.length + 1}`,
          createdAt: new Date('2026-07-27T12:00:00.000Z'),
          ...data
        };
        flowPromptMessages.push(row);
        return row;
      },
      findMany: async ({ where }: { where: { flowPromptId: string; deliveryPartKey?: { in: string[] } } }) => (
        flowPromptMessages.filter((candidate) => (
          candidate.flowPromptId === where.flowPromptId
          && (!where.deliveryPartKey || where.deliveryPartKey.in.includes(candidate.deliveryPartKey))
        ))
      ),
      findUnique: async ({ where, include }: {
        where: { pollWaMsgId?: string; deliveryPartKey?: string };
        include?: { flowPrompt?: boolean };
      }) => {
        const row = flowPromptMessages.find((candidate) => (
          (where.pollWaMsgId !== undefined && candidate.pollWaMsgId === where.pollWaMsgId)
          || (where.deliveryPartKey !== undefined && candidate.deliveryPartKey === where.deliveryPartKey)
        ));
        if (!row) {
          return null;
        }
        return {
          ...row,
          ...(include?.flowPrompt
            ? { flowPrompt: flowPrompts.find((candidate) => candidate.id === row.flowPromptId) }
            : {})
        };
      }
    },
    $transaction: async (operation: (transaction: any) => Promise<unknown>) => operation({
      ...db,
      $queryRaw: async () => session
        ? [{ id: session.id, status: session.status, runtimeBindingId: session.runtimeBindingId }]
        : []
    })
  };
  const audit = {
    record: vi.fn(async () => undefined)
  };
  return {
    transport,
    engine: new FlowEngine(
      transport,
      db,
      audit,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    )
  };
}

function mockMessageId(chatId: string, localId: string): string {
  return chatId.endsWith('@g.us')
    ? `true_${chatId}_${localId}_bot@mock`
    : `true_${chatId}_${localId}`;
}
