import { describe, expect, it, vi } from 'vitest';
import { FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { parseCommand } from '../src/adminBot/router/commandParser';
import {
  PrivateManagedTargetFlow,
  PRIVATE_MANAGED_TARGET_FLOW_TYPE
} from '../src/adminBot/router/privateManagedTargetFlow';
import {
  FlowEngine,
  type FlowPromptLock,
  type FlowPromptLockHandlerOptions
} from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition } from '../src/adminBot/flows/flowTypes';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { IdentityAddressTestDouble, identityAddressResolution, testMessageActor } from './identityAddressTestDouble';
import { startChatArchiveFlow } from '../src/adminBot/commands/chatArchiveFlow';

describe('Chat Archive prompt regression', () => {
  it.each(['scope', 'chats', 'matches'])('delivers the %s step through the real engine and prompt validator', async step => {
    const transport = new MockTransportAdapter();
    const db = flowDatabaseStub();
    const engine = new FlowEngine(transport, db, { record: vi.fn() }, undefined,
      'runtime-1', undefined, undefined, new IdentityAddressTestDouble());
    const candidates = Array.from({ length: 44 }, (_, index) => ({
      chatId: `chat-${index}@g.us`, title: `Chat ${index}`, label: `Chat ${index}`
    }));
    const startFlowForIdentity = vi.fn(async input => engine.startFlow({
      message: message('/chatarchive'), definition: input.definition, startStepId: step,
      initialData: { ...input.initialData, scope: ['core.chatarchive.scope.all'], chats: ['core.chatarchive.chat.all'],
        query: { query: 'needle', matches: candidates.map(({ chatId }) => ({ chatId, count: 1 })) } }
    }));
    await expect(startChatArchiveFlow({
      flowEngine: { startFlowForIdentity } as never,
      archive: { messageCountsByChat: vi.fn(), searchSnippetSelection: vi.fn() }, exporter: {} as never,
      access: { readableChatsForActor: vi.fn() },
      runtimeConfig: {} as never, config: {} as never
    }, {
      context: { message: message('/chatarchive'), actor: testMessageActor('owner@c.us'), t: (key: string) => key } as never,
      candidates,
      scopeChoices: [
        { scopeId: 'scope-a', label: 'A', chatIds: candidates.slice(0, 22).map(c => c.chatId) },
        { scopeId: 'scope-b', label: 'B', chatIds: candidates.slice(22).map(c => c.chatId) }
      ]
    })).resolves.toMatchObject({ handled: true });
    expect(db.flowPrompt.create).toHaveBeenCalled();
    expect(db.flowSession.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: FlowSessionStatus.CANCELLED })
    }));
    expect(transport.sentMessages.length).toBeGreaterThan(0);
  });
});

describe('PrivateManagedTargetFlow', () => {
  it('presents a deferred private help target selection as a single-answer WhatsApp poll', async () => {
    const transport = new MockTransportAdapter();
    const db = flowDatabaseStub();
    const engine = new FlowEngine(
      transport,
      db as never,
      { record: vi.fn(async () => undefined) },
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    const flow = new PrivateManagedTargetFlow(engine, vi.fn(), translate);
    const command = parseCommand('/help status');
    if (!command) {
      throw new Error('expected command');
    }

    await flow.start({
      message: message('/help status'),
      actor: testMessageActor('owner@c.us', ['owner@c.us', 'owner@lid']),
      command,
      selection: {
        choices: [
          { id: 'scope-community:community@g.us', label: 'Testing community', scopeId: 'scope-community' },
          { id: 'scope-topo:topo@g.us', label: 'Topo & Maré', scopeId: 'scope-topo' }
        ]
      },
      t: translate
    });

    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: {
          text: 'To leave this guided setup before it finishes, send /cancel.'
        }
      },
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: 'Which target for /help status?',
          options: ['1) Testing community', '2) Topo & Maré'],
          config: { allowMultipleAnswers: false }
        }
      }
    ]);
    // A private single-answer poll needs no companion hint (pollCompanionText adds hints only for free text, split polls and group votes).
    expect(transport.sentMessages).toHaveLength(2);
  });

  it('persists the command and resumes it from a selected target after restart', async () => {
    const first = flowEngineStub();
    const firstExecute = vi.fn();
    const flow = new PrivateManagedTargetFlow(first.engine, firstExecute, translate);
    const command = parseCommand('/event');
    if (!command) {
      throw new Error('expected command');
    }

    await flow.start({
      message: message(),
      actor: {
        wid: 'owner@c.us',
        identityAddress: identityAddressResolution('owner@c.us', ['owner@c.us', 'owner@lid']),
        fromMe: false
      },
      command,
      selection: {
        choices: [
          { id: 'community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
          { id: 'community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
        ]
      },
      t: translate
    });

    const startInput = first.startFlow.mock.calls[0]?.[0];
    expect(startInput).toMatchObject({
      definition: {
        flowType: PRIVATE_MANAGED_TARGET_FLOW_TYPE,
        completionReply: false,
        steps: {
          target: {
            kind: 'choice'
          }
        }
      },
      message: expect.objectContaining({ body: '/event' }),
      initialData: {
        pending: {
          commandBody: '/event',
          question: 'Which target for /event?',
          choices: [
            { id: 'community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
            { id: 'community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
          ]
        }
      }
    });
    const definition = startInput?.definition as FlowDefinition;
    const state = {
      currentStepId: 'target',
      history: ['target'],
      data: {
        ...(startInput?.initialData ?? {}),
        target: ['community-b@g.us']
      }
    };
    expect(definition.steps.target?.optionsForState?.(state)).toEqual([
      { label: 'Community A', value: 'community-a@g.us' },
      { label: 'Community B', value: 'community-b@g.us' }
    ]);

    const restarted = flowEngineStub({
      id: 'flow-session-1',
      flowType: PRIVATE_MANAGED_TARGET_FLOW_TYPE,
      status: FlowSessionStatus.COMPLETED,
      chatId: 'owner@c.us',
      identityId: 'owner@c.us',
      state,
      expiresAt: new Date('2026-07-27T15:30:00.000Z')
    });
    const execute = vi.fn().mockResolvedValue(undefined);
    new PrivateManagedTargetFlow(restarted.engine, execute, translate);

    await restarted.promptHandler?.(promptLock(), new MockTransportAdapter());

    expect(PRIVATE_MANAGED_TARGET_FLOW_TYPE).toBe('core.command.private-managed-target.v2');
    expect(restarted.promptHandlerPurpose).toBe(
      'flow.core.command.private-managed-target.v2.target'
    );
    expect(restarted.promptHandlerOptions).toEqual({ recoverLocked: true });
    expect(restarted.acknowledgePromptLock).toHaveBeenCalledWith('flow-prompt-1');
    expect(restarted.acknowledgePromptLock.mock.invocationCallOrder[0])
      .toBeLessThan(execute.mock.invocationCallOrder[0]!);
    expect(execute).toHaveBeenCalledWith({
      message: expect.objectContaining({
        id: 'message-1',
        body: '/event',
        timestamp: new Date('2026-07-27T15:00:00.000Z')
      }),
      actor: {
        wid: 'owner@c.us',
        identityAddress: identityAddressResolution('owner@c.us', ['owner@c.us', 'owner@lid']),
        fromMe: false
      },
      command: expect.objectContaining({
        namespace: 'event',
        rawBody: '/event'
      }),
      privateManagedTargetId: 'community-b@g.us',
      scopeId: 'scope-b'
    });
    expect(firstExecute).not.toHaveBeenCalled();
  });

  it('does not execute a restored command when another dispatch already claimed its lock', async () => {
    const restarted = flowEngineStub(completedSnapshot());
    restarted.acknowledgePromptLock.mockResolvedValue(false);
    const execute = vi.fn().mockResolvedValue(undefined);
    new PrivateManagedTargetFlow(restarted.engine, execute, translate);

    await expect(restarted.promptHandler?.(promptLock(), new MockTransportAdapter()))
      .resolves.toBe(true);

    expect(restarted.acknowledgePromptLock).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it('cannot replay a restored command after execution fails beyond the durable claim', async () => {
    const restarted = flowEngineStub(completedSnapshot());
    restarted.acknowledgePromptLock
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const execute = vi.fn().mockRejectedValue(new Error('command failed after claim'));
    new PrivateManagedTargetFlow(restarted.engine, execute, translate);
    const lock = promptLock();
    const transport = new MockTransportAdapter();

    await expect(restarted.promptHandler?.(lock, transport))
      .rejects.toThrow('command failed after claim');
    await expect(restarted.promptHandler?.(lock, transport)).resolves.toBe(true);

    expect(restarted.acknowledgePromptLock).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('leaves all legacy v1 terminal locks untouched when v2 recovery starts', async () => {
    const legacyFlowType = 'core.command.private-managed-target';
    const legacyPurpose = `flow.${legacyFlowType}.target`;
    const sessions = Array.from({ length: 24 }, (_, index) => ({
      id: `legacy-session-${index + 1}`,
      flowType: legacyFlowType,
      status: FlowSessionStatus.COMPLETED
    }));
    const prompts = sessions.map((session, index) => ({
      id: `legacy-prompt-${index + 1}`,
      purpose: legacyPurpose,
      flowSessionId: session.id,
      status: 'LOCKED'
    }));
    const flowSessionFindMany = vi.fn(async ({ where }: {
      where: { flowType?: string; status?: FlowSessionStatus };
    }) => sessions.filter((session) => (
      (!where.flowType || session.flowType === where.flowType)
      && (!where.status || session.status === where.status)
    )));
    const flowSessionFindUnique = vi.fn();
    const flowSessionUpdate = vi.fn();
    const flowPromptFindMany = vi.fn(async ({ where }: {
      where: { purpose?: string; status?: string; nativeBindingId?: string; nativeReplyPending?: boolean };
    }) => prompts.filter((prompt) => (
      (!where.purpose || prompt.purpose === where.purpose)
      && (!where.status || prompt.status === where.status)
    )));
    const flowPromptUpdateMany = vi.fn();
    const transport = new MockTransportAdapter();
    const engine = new FlowEngine(
      transport,
      {
        flowSession: {
          findMany: flowSessionFindMany,
          findUnique: flowSessionFindUnique,
          update: flowSessionUpdate
        },
        flowPrompt: {
          findMany: flowPromptFindMany,
          updateMany: flowPromptUpdateMany
        }
      } as never,
      undefined,
      undefined,
      'runtime-1'
    );
    const execute = vi.fn();
    new PrivateManagedTargetFlow(engine, execute, translate);

    engine.markTransportReady();
    await vi.waitFor(() => expect(flowPromptFindMany).toHaveBeenCalled());

    expect(flowSessionFindMany.mock.calls.every(([input]) => (
      input.where.flowType === PRIVATE_MANAGED_TARGET_FLOW_TYPE
    ))).toBe(true);
    // Startup can also restore pending native replies and typed completion approvals.
    // None of those readers may match a legacy terminal lock.
    for (const [{ where }] of flowPromptFindMany.mock.calls) {
      if (where.nativeBindingId === 'runtime-1' && where.nativeReplyPending) {
        expect(where.status).toBe('OPEN');
      } else {
        expect([`flow.${PRIVATE_MANAGED_TARGET_FLOW_TYPE}.target`, 'core.flow.completion.approval.v1']).toContain(where.purpose);
      }
    }
    expect(flowSessionFindUnique).not.toHaveBeenCalled();
    expect(flowSessionUpdate).not.toHaveBeenCalled();
    expect(flowPromptUpdateMany).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([]);
    expect(prompts).toHaveLength(24);
    expect(prompts.every((prompt) => prompt.status === 'LOCKED')).toBe(true);
  });
});

function flowEngineStub(snapshot?: Awaited<ReturnType<FlowEngine['getSessionSnapshot']>>) {
  let definition: FlowDefinition | undefined;
  let promptHandler: ((lock: FlowPromptLock, transport: MockTransportAdapter) => Promise<boolean | void> | boolean | void) | undefined;
  let promptHandlerPurpose: string | undefined;
  let promptHandlerOptions: FlowPromptLockHandlerOptions | undefined;
  const startFlow = vi.fn().mockResolvedValue({ flowSessionId: 'flow-session-1' });
  const acknowledgePromptLock = vi.fn().mockResolvedValue(true);
  const engine = {
    register: vi.fn((candidate: FlowDefinition) => {
      definition = candidate;
    }),
    registerPromptHandler: vi.fn((
      purpose: string,
      handler: typeof promptHandler,
      options?: FlowPromptLockHandlerOptions
    ) => {
      promptHandlerPurpose = purpose;
      promptHandler = handler;
      promptHandlerOptions = options;
    }),
    startFlow,
    getSessionSnapshot: vi.fn().mockResolvedValue(snapshot),
    acknowledgePromptLock
  } as unknown as FlowEngine;
  return {
    engine,
    startFlow,
    acknowledgePromptLock,
    get definition() {
      return definition;
    },
    get promptHandler() {
      return promptHandler;
    },
    get promptHandlerPurpose() {
      return promptHandlerPurpose;
    },
    get promptHandlerOptions() {
      return promptHandlerOptions;
    }
  };
}

function completedSnapshot(): NonNullable<Awaited<ReturnType<FlowEngine['getSessionSnapshot']>>> {
  return {
    id: 'flow-session-1',
    flowType: PRIVATE_MANAGED_TARGET_FLOW_TYPE,
    status: FlowSessionStatus.COMPLETED,
    chatId: 'owner@c.us',
    identityId: 'owner@c.us',
    state: {
      currentStepId: 'target',
      history: ['target'],
      data: {
        pending: {
          commandBody: '/event',
          commandMentions: [],
          question: 'Which target for /event?',
          commandFailedText: 'Command failed.',
          choices: [
            { id: 'community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
            { id: 'community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
          ],
          actor: {
            wid: 'owner@c.us',
            identityAddress: identityAddressResolution('owner@c.us', ['owner@c.us', 'owner@lid']),
            fromMe: false
          },
          message: {
            id: 'message-1',
            chatId: 'owner@c.us',
            authorWid: 'owner@c.us',
            senderWid: 'owner@c.us',
            senderDisplayName: 'Owner',
            fromMe: false,
            timestamp: '2026-07-27T15:00:00.000Z',
            type: 'chat',
            body: '/event',
            hasMedia: false,
            links: [],
            mentions: [],
            context: 'private'
          }
        },
        target: ['community-b@g.us']
      }
    },
    expiresAt: new Date('2026-07-27T15:30:00.000Z')
  };
}

function promptLock(): FlowPromptLock {
  return {
    flowPromptId: 'flow-prompt-1',
    purpose: `flow.${PRIVATE_MANAGED_TARGET_FLOW_TYPE}.target`,
    flowSessionId: 'flow-session-1',
    stepId: 'target',
    subjectType: 'FlowSession',
    subjectId: 'flow-session-1',
    voterIdentityId: 'identity:owner@c.us',
    voterWid: 'owner@c.us',
    selectedOptions: [{
      id: 'option-2',
      label: 'Community B',
      number: 2
    }],
    selectionRule: PollSelectionRule.SINGLE
  };
}

function translate(key: string, params?: Record<string, unknown>): string {
  if (key === 'core.flow.startHelp') {
    return 'To leave this guided setup before it finishes, send /cancel.';
  }
  if (key === 'core.guard.privateManagedTargetQuestion') {
    return `Which target for ${params?.command}?`;
  }
  if (key === 'core.flow.choice.instruction.poll') {
    return 'Vote for one option in the poll above. Your first valid choice is final. You can also reply with the option number.';
  }
  if (key === 'core.router.commandFailed') {
    return 'Command failed.';
  }
  return key;
}

function message(body = '/event'): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'owner@c.us',
    authorWid: 'owner@c.us',
    senderWid: 'owner@c.us',
    senderDisplayName: 'Owner',
    fromMe: false,
    timestamp: new Date('2026-07-27T15:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function flowDatabaseStub() {
  let promptSequence = 0;
  let promptMessageSequence = 0;
  let session: Record<string, any> | undefined;
  const prompts: Array<Record<string, any>> = [];
  const promptMessages: Array<Record<string, any>> = [];
  const db: any = {
    flowSession: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        session = {
          id: 'flow-session-1',
          status: FlowSessionStatus.ACTIVE,
          ...data
        };
        return session;
      }),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
        session?.id === where.id ? session : null
      )),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(session ?? {}, data);
        return session ?? {};
      }),
      updateMany: vi.fn(async ({ where, data }: {
        where: Record<string, any>;
        data: Record<string, unknown>;
      }) => {
        if (
          !session
          || (where.id !== undefined && session.id !== where.id)
          || (where.runtimeBindingId !== undefined && session.runtimeBindingId !== where.runtimeBindingId)
          || (where.status !== undefined && session.status !== where.status)
          || (where.stateJson?.equals !== undefined
            && JSON.stringify(session.stateJson) !== JSON.stringify(where.stateJson.equals))
        ) {
          return { count: 0 };
        }
        Object.assign(session, data);
        return { count: 1 };
      })
    },
    menuOption: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 0 }))
    },
    flowPrompt: {
      findUnique: vi.fn(async ({ where, include }: {
        where: { id?: string; deliveryKey?: string };
        include?: { messages?: boolean };
      }) => {
        const row = prompts.find((candidate) => (
          (where.id !== undefined && candidate.id === where.id)
          || (where.deliveryKey !== undefined && candidate.deliveryKey === where.deliveryKey)
        ));
        return row
          ? {
              ...row,
              ...(include?.messages
                ? { messages: promptMessages.filter((message) => message.flowPromptId === row.id) }
                : {})
            }
          : null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `flow-prompt-${++promptSequence}`,
          status: 'PENDING_DELIVERY',
          createdAt: new Date('2026-07-27T15:00:00.000Z'),
          updatedAt: new Date('2026-07-27T15:00:00.000Z'),
          expiresAt: null,
          deliveryCompletedAt: null,
          deliveryFailedAt: null,
          deliveryLastError: null,
          deliveryLastOutcome: null,
          ...data
        };
        prompts.push(row);
        return { ...row, messages: [] };
      }),
      update: vi.fn(async ({ where, data }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const row = prompts.find((candidate) => candidate.id === where.id);
        if (!row) {
          throw new Error(`Unknown flow prompt ${where.id}`);
        }
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: {
        where: Record<string, any>;
        data: Record<string, unknown>;
      }) => {
        const rows = prompts.filter((candidate) => (
          (where.id === undefined || candidate.id === where.id)
          && (where.flowSessionId === undefined || candidate.flowSessionId === where.flowSessionId)
          && (where.status === undefined
            || candidate.status === where.status
            || where.status?.in?.includes(candidate.status))
          && (where.deliveryRoute === undefined || candidate.deliveryRoute === where.deliveryRoute)
          && (where.deliveryCompletedAt === undefined || candidate.deliveryCompletedAt === where.deliveryCompletedAt)
          && (!where.flowSession?.is || Boolean(
            session
            && session.id === candidate.flowSessionId
            && (where.flowSession.is.status === undefined || session.status === where.flowSession.is.status)
            && (where.flowSession.is.runtimeBindingId === undefined
              || session.runtimeBindingId === where.flowSession.is.runtimeBindingId)
          ))
        ));
        rows.forEach((row) => Object.assign(row, data, { updatedAt: new Date() }));
        return { count: rows.length };
      })
    },
    flowPromptMessage: {
      findUnique: vi.fn(async ({ where }: {
        where: { pollWaMsgId?: string; deliveryPartKey?: string };
      }) => promptMessages.find((candidate) => (
        (where.pollWaMsgId !== undefined && candidate.pollWaMsgId === where.pollWaMsgId)
        || (where.deliveryPartKey !== undefined && candidate.deliveryPartKey === where.deliveryPartKey)
      )) ?? null),
      findMany: vi.fn(async ({ where }: {
        where: { flowPromptId: string; deliveryPartKey?: { in: string[] } };
      }) => promptMessages.filter((candidate) => (
        candidate.flowPromptId === where.flowPromptId
        && (!where.deliveryPartKey || where.deliveryPartKey.in.includes(candidate.deliveryPartKey))
      ))),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `flow-prompt-message-${++promptMessageSequence}`,
          createdAt: new Date('2026-07-27T15:00:00.000Z'),
          ...data
        };
        promptMessages.push(row);
        return row;
      })
    }
  };
  db.$transaction = async (operation: (transaction: typeof db) => Promise<unknown>) => operation({
    ...db,
    $queryRaw: async () => session
      ? [{ id: session.id, status: session.status, runtimeBindingId: session.runtimeBindingId }]
      : []
  });
  return db;
}
