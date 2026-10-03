import { FlowPromptStatus, PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { FlowEngine, type FlowPromptLock } from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition } from '../src/adminBot/flows/flowTypes';
import { MockTransportAdapter } from './support/transportTypes';

describe('FlowEngine prompt lock dispatch', () => {
  it('dispatches locks to handlers registered for the lock purpose', async () => {
    const transport = new MockTransportAdapter();
    const engine = new FlowEngine(transport);
    const observed: string[] = [];

    engine.registerPromptHandler('example.approve', (lock, activeTransport) => {
      expect(activeTransport).toBe(transport);
      observed.push(`${lock.purpose}:${lock.subjectId}`);
    });

    await expect(engine.dispatchPromptLock(lockFor('example.approve'), transport)).resolves.toBe(true);
    expect(observed).toEqual(['example.approve:subject-1']);
  });

  it('returns false when no handler is registered for the lock purpose', async () => {
    const transport = new MockTransportAdapter();
    const engine = new FlowEngine(transport);

    await expect(engine.dispatchPromptLock(lockFor('unknown.purpose'), transport)).resolves.toBe(false);
  });

  it('supports multiple handlers for one purpose and ignores explicit false results', async () => {
    const engine = new FlowEngine(new MockTransportAdapter());
    const observed: string[] = [];

    engine.registerPromptHandler('owner.onboarding', () => false);
    engine.registerPromptHandler('owner.onboarding', () => {
      observed.push('handled');
    });

    await expect(engine.dispatchPromptLock(lockFor('owner.onboarding'))).resolves.toBe(true);
    expect(observed).toEqual(['handled']);
  });

  it('rejects blank handler purposes', () => {
    const engine = new FlowEngine(new MockTransportAdapter());

    expect(() => engine.registerPromptHandler(' ', () => undefined)).toThrow('FlowPrompt lock handler purpose is required.');
  });

  it('rejects mixed recovery contracts for one prompt purpose', () => {
    const engine = new FlowEngine(new MockTransportAdapter());

    engine.registerPromptHandler('example.mixed', () => true);

    expect(() => engine.registerPromptHandler(
      'example.mixed',
      () => true,
      { recoverLocked: true }
    )).toThrow('FlowPrompt lock handler purpose "example.mixed" cannot mix recovery modes.');
  });

  it('does not advance or invoke an ordinary registered flow handler during lock recovery', async () => {
    const purpose = 'flow.ordinary-flow.confirm';
    const persistedPrompt = persistedFlowPrompt(purpose);
    const db = flowDispatchDatabase(persistedPrompt);
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      db.client as never,
      undefined,
      undefined,
      'runtime-1'
    );
    const handler = vi.fn(() => true);
    engine.register(flowDefinition('ordinary-flow'));
    engine.registerPromptHandler(purpose, handler);
    engine.markTransportReady();

    await expect(engine.recoverLockedPromptLocks({ purpose })).resolves.toEqual({
      discovered: 1,
      handled: 0,
      failed: 0
    });
    await vi.waitFor(() => expect(db.client.flowSession.findMany).toHaveBeenCalled());

    expect(handler).not.toHaveBeenCalled();
    expect(db.client.flowSession.findUnique).not.toHaveBeenCalled();
    expect(persistedPrompt.status).toBe(FlowPromptStatus.LOCKED);
  });

  it('acknowledges a successfully handled ordinary registered flow lock', async () => {
    const purpose = 'flow.ordinary-flow.confirm';
    const persistedPrompt = persistedFlowPrompt(purpose);
    const db = flowDispatchDatabase(persistedPrompt);
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      db.client as never,
      undefined,
      undefined,
      'runtime-1'
    );
    const handler = vi.fn(() => true);
    engine.register(flowDefinition('ordinary-flow'));
    engine.registerPromptHandler(purpose, handler);

    await expect(engine.dispatchPromptLock(lockFor(purpose, {
      flowPromptId: persistedPrompt.id,
      flowSessionId: 'flow-session-1',
      stepId: 'confirm',
      subjectType: 'FlowSession',
      subjectId: 'flow-session-1'
    }))).resolves.toBe(true);

    expect(handler).toHaveBeenCalledOnce();
    expect(persistedPrompt.status).toBe(FlowPromptStatus.CANCELLED);
  });

  it('rediscovers a persisted locked prompt after restart and retries until it is acknowledged', async () => {
    const persistedPrompt = {
      id: 'persisted-lock-1',
      purpose: 'gallery.complete',
      flowSessionId: null,
      stepId: null,
      subjectType: 'FlowSession',
      subjectId: 'flow-session-1',
      question: 'Confirm?',
      optionsJson: [{ id: 'yes', label: 'Yes', number: 1 }],
      eligibleVoterIdentityIdsJson: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      minSelections: 1,
      maxSelections: 1,
      status: FlowPromptStatus.LOCKED as FlowPromptStatus,
      expiresAt: null,
      lockedOptionIdsJson: ['yes'],
      lockedOptionLabelsJson: ['Yes'],
      lockedByIdentityId: 'identity:owner@c.us',
      lockedByWid: 'owner@c.us',
      lockedAt: new Date('2026-08-03T09:00:00.000Z'),
      createdAt: new Date('2026-08-03T08:59:00.000Z')
    };
    const db = {
      flowPrompt: {
        findMany: vi.fn(async ({ where }: { where: PromptFindManyWhere }) => (
          promptMatchesFindManyWhere(persistedPrompt, where)
            ? [persistedPrompt]
            : []
        )),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
          persistedPrompt.id === where.id ? persistedPrompt : null
        )),
        updateMany: vi.fn(async ({ where, data }: {
          where: { id: string; status: FlowPromptStatus };
          data: { status: FlowPromptStatus };
        }) => {
          if (persistedPrompt.id !== where.id || persistedPrompt.status !== where.status) {
            return { count: 0 };
          }
          persistedPrompt.status = data.status;
          return { count: 1 };
        })
      }
    };
    const engineAfterRestart = new FlowEngine(
      new MockTransportAdapter(),
      db as never,
      undefined,
      undefined,
      'runtime-1'
    );
    const attempts = vi.fn();

    engineAfterRestart.registerPromptHandler('gallery.complete', async (lock) => {
      attempts();
      if (attempts.mock.calls.length === 1) {
        throw new Error('queue temporarily unavailable');
      }
      await engineAfterRestart.acknowledgePromptLock(lock.flowPromptId);
      return true;
    }, { recoverLocked: true, retryDelaysMs: [1] });
    engineAfterRestart.markTransportReady();

    await vi.waitFor(() => {
      expect(attempts).toHaveBeenCalledTimes(2);
      expect(persistedPrompt.status).toBe(FlowPromptStatus.CANCELLED);
    });
    await expect(engineAfterRestart.getLockedPromptLock(persistedPrompt.id)).resolves.toBeUndefined();
  });

  it('persists the first recoverable lock decision and reuses it across policy changes', async () => {
    const prompt = persistedFlowPrompt('flow.ordinary-flow.confirm');
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      stateJson: {
        currentStepId: 'confirm',
        history: ['confirm'],
        data: { confirm: ['yes'] }
      } as Record<string, unknown>
    };
    const db = {
      flowPrompt: {
        findUnique: vi.fn(async () => ({
          status: prompt.status,
          flowSession: session
        }))
      },
      flowSession: {
        updateMany: vi.fn(async ({ where, data }: {
          where: { id: string; runtimeBindingId: string; stateJson: { equals: unknown } };
          data: { stateJson: Record<string, unknown> };
        }) => {
          if (
            where.id !== session.id
            || where.runtimeBindingId !== session.runtimeBindingId
            || JSON.stringify(where.stateJson.equals) !== JSON.stringify(session.stateJson)
          ) {
            return { count: 0 };
          }
          session.stateJson = data.stateJson;
          return { count: 1 };
        })
      }
    };
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      db as never,
      undefined,
      undefined,
      'runtime-1'
    );

    await expect(engine.getPromptLockDecision(prompt.id)).resolves.toBeUndefined();
    await expect(engine.recordPromptLockDecision(prompt.id, {
      kind: 'denied',
      messageKey: 'poll.creationDisabled'
    })).resolves.toEqual({
      kind: 'denied',
      messageKey: 'poll.creationDisabled'
    });
    await expect(engine.recordPromptLockDecision(prompt.id, {
      kind: 'create'
    })).resolves.toEqual({
      kind: 'denied',
      messageKey: 'poll.creationDisabled'
    });
    await expect(engine.getPromptLockDecision(prompt.id)).resolves.toEqual({
      kind: 'denied',
      messageKey: 'poll.creationDisabled'
    });
    const stateData = session.stateJson.data as Record<string, unknown>;
    stateData.linkRequest = { requestToken: 'private-token' };
    stateData.keep = 'retained';
    const decisions = stateData.__promptLockDecisions as Record<string, unknown>;
    decisions['other-lock'] = { kind: 'keep' };

    await expect(engine.redactPromptLockSessionData(prompt.id, ['linkRequest'])).resolves.toBe(true);
    expect(session.stateJson.data).toEqual({
      confirm: ['yes'],
      keep: 'retained',
      __promptLockDecisions: {
        'other-lock': { kind: 'keep' }
      }
    });
    await expect(engine.getPromptLockDecision(prompt.id)).resolves.toBeUndefined();
    await expect(engine.redactPromptLockSessionData(prompt.id, ['linkRequest'])).resolves.toBe(true);
    await expect(engine.redactPromptLockSessionData(prompt.id, [])).rejects.toThrow(
      'At least one FlowSession data key is required'
    );
    expect(db.flowSession.updateMany).toHaveBeenCalledTimes(2);
  });

  it('retries a live registered flow-step handler failure without a restart', async () => {
    vi.useFakeTimers();
    const persistedPrompt = {
      id: 'registered-flow-lock-1',
      purpose: 'flow.gallery-upload.confirm',
      flowSessionId: null,
      stepId: null,
      subjectType: 'FlowSession',
      subjectId: 'flow-session-1',
      question: 'Confirm?',
      optionsJson: [{ id: 'yes', label: 'Yes', number: 1 }],
      eligibleVoterIdentityIdsJson: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      minSelections: 1,
      maxSelections: 1,
      status: FlowPromptStatus.CANCELLED as FlowPromptStatus,
      expiresAt: null,
      lockedOptionIdsJson: ['yes'],
      lockedOptionLabelsJson: ['Yes'],
      lockedByIdentityId: 'identity:owner@c.us',
      lockedByWid: 'owner@c.us',
      lockedAt: new Date('2026-08-03T09:00:00.000Z'),
      createdAt: new Date('2026-08-03T08:59:00.000Z')
    };
    const db = {
      flowSession: {
        findMany: vi.fn(async () => [])
      },
      flowPrompt: {
        findMany: vi.fn(async ({ where }: { where: PromptFindManyWhere }) => (
          promptMatchesFindManyWhere(persistedPrompt, where)
            ? [persistedPrompt]
            : []
        )),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
          persistedPrompt.id === where.id ? persistedPrompt : null
        )),
        updateMany: vi.fn(async ({ where, data }: {
          where: { id: string; status: FlowPromptStatus };
          data: { status: FlowPromptStatus };
        }) => {
          if (persistedPrompt.id !== where.id || persistedPrompt.status !== where.status) {
            return { count: 0 };
          }
          persistedPrompt.status = data.status;
          return { count: 1 };
        })
      }
    };
    const definition: FlowDefinition = {
      flowType: 'gallery-upload',
      t: (key) => key,
      initialStepId: 'confirm',
      context: 'private',
      timeoutMinutes: 10,
      steps: {
        confirm: {
          id: 'confirm',
          kind: 'choice',
          prompt: 'Confirm?',
          options: [{ label: 'Yes', value: 'yes' }]
        }
      }
    };
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      db as never,
      undefined,
      undefined,
      'runtime-1'
    );
    const attempts = vi.fn();
    engine.register(definition);
    engine.registerPromptHandler(persistedPrompt.purpose, async (lock) => {
      attempts();
      if (attempts.mock.calls.length === 1) {
        throw new Error('queue temporarily unavailable');
      }
      await engine.acknowledgePromptLock(lock.flowPromptId);
      return true;
    }, { recoverLocked: true });
    engine.markTransportReady();
    await vi.advanceTimersByTimeAsync(0);
    persistedPrompt.status = FlowPromptStatus.LOCKED;

    await expect(engine.dispatchPromptLock(lockFor(persistedPrompt.purpose)))
      .rejects.toThrow('queue temporarily unavailable');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(attempts).toHaveBeenCalledTimes(2);
    expect(persistedPrompt.status).toBe(FlowPromptStatus.CANCELLED);
    vi.useRealTimers();
  });
});

function lockFor(purpose: string, overrides: Partial<FlowPromptLock> = {}): FlowPromptLock {
  return {
    flowPromptId: 'flow-prompt-1',
    purpose,
    subjectType: 'ExampleSubject',
    subjectId: 'subject-1',
    voterIdentityId: 'identity:owner@c.us',
    voterWid: 'owner@c.us',
    selectedOptions: [{ id: 'approve', label: 'Approve', number: 1 }],
    selectionRule: PollSelectionRule.SINGLE,
    ...overrides
  };
}

function flowDefinition(flowType: string): FlowDefinition {
  return {
    flowType,
    t: (key) => key,
    initialStepId: 'confirm',
    context: 'private',
    timeoutMinutes: 10,
    steps: {
      confirm: {
        id: 'confirm',
        kind: 'choice',
        prompt: 'Confirm?',
        options: [{ label: 'Yes', value: 'yes' }]
      }
    }
  };
}

function persistedFlowPrompt(purpose: string) {
  const deliveryKey = 'flow-step:ordinary-confirm';
  return {
    id: 'ordinary-flow-lock-1',
    purpose,
    flowSessionId: 'flow-session-1',
    stepId: 'confirm',
    subjectType: 'FlowSession',
    subjectId: 'flow-session-1',
    question: 'Confirm?',
    optionsJson: [{ id: 'yes', label: 'Yes', number: 1 }],
    eligibleVoterIdentityIdsJson: ['identity:owner@c.us'],
    selectionRule: PollSelectionRule.SINGLE,
    minSelections: 1,
    maxSelections: 1,
    status: FlowPromptStatus.LOCKED as FlowPromptStatus,
    expiresAt: null,
    lockedOptionIdsJson: ['yes'],
    lockedOptionLabelsJson: ['Yes'],
    lockedByIdentityId: 'identity:owner@c.us',
    lockedByWid: 'owner@c.us',
    lockedAt: new Date('2026-08-03T09:00:00.000Z'),
    deliveryKey,
    deliveryCompletedAt: new Date('2026-08-03T08:59:30.000Z'),
    createdAt: new Date('2026-08-03T08:59:00.000Z')
  };
}

function flowDispatchDatabase(persistedPrompt: ReturnType<typeof persistedFlowPrompt>) {
  const session = {
    id: 'flow-session-1',
    runtimeBindingId: 'runtime-1',
    flowType: 'ordinary-flow',
    status: 'COMPLETED',
    chatId: 'owner@c.us',
    identityId: 'owner@c.us',
    stateJson: {
      currentStepId: 'confirm',
      history: ['confirm'],
      data: { confirm: ['yes'] },
      initialPromptDelivery: {
        deliveryKey: persistedPrompt.deliveryKey,
        stepId: 'confirm',
        status: 'delivered',
        updatedAt: '2026-08-03T08:59:30.000Z'
      }
    },
    expiresAt: new Date('2026-08-03T09:10:00.000Z')
  };
  return {
    client: {
      flowSession: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
          where.id === session.id ? session : null
        ))
      },
      flowPrompt: {
        findMany: vi.fn(async ({ where }: { where: PromptFindManyWhere }) => (
          promptMatchesFindManyWhere(persistedPrompt, where)
            ? [persistedPrompt]
            : []
        )),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
          persistedPrompt.id === where.id ? persistedPrompt : null
        )),
        updateMany: vi.fn(async ({ where, data }: {
          where: { id: string; status: FlowPromptStatus };
          data: { status: FlowPromptStatus };
        }) => {
          if (persistedPrompt.id !== where.id || persistedPrompt.status !== where.status) {
            return { count: 0 };
          }
          persistedPrompt.status = data.status;
          return { count: 1 };
        })
      }
    }
  };
}

type PromptFindManyWhere = {
  purpose?: string | undefined;
  status?: FlowPromptStatus | undefined;
  subjectType?: string | undefined;
  lockedOptionIdsJson?: { equals?: unknown } | undefined;
};

function promptMatchesFindManyWhere(
  prompt: {
    purpose: string;
    status: FlowPromptStatus;
    subjectType: string;
    lockedOptionIdsJson: unknown;
  },
  where: PromptFindManyWhere
): boolean {
  return (where.purpose === undefined || prompt.purpose === where.purpose)
    && (where.status === undefined || prompt.status === where.status)
    && (where.subjectType === undefined || prompt.subjectType === where.subjectType)
    && (
      where.lockedOptionIdsJson?.equals === undefined
      || JSON.stringify(prompt.lockedOptionIdsJson) === JSON.stringify(where.lockedOptionIdsJson.equals)
    );
}
