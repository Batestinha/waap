import { FlowPromptStatus, FlowSessionStatus, OutboxStatus, type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { runtimeBoundPromptSubjectType } from '../src/adminBot/flows/runtimeBoundPrompt';
import { recoverStartupJobs } from '../src/platform/jobs/startupRecovery';
import type { BotJobQueue } from '../src/platform/jobs/queue';
import { OUTBOX_WAKE_JOB_NAME, type OutboxDeliveryQueue } from '../src/platform/outbox/outboxDeliveryQueue';
import type { OutboxService } from '../src/platform/outbox/outboxService';

describe('recoverStartupJobs', () => {
  it('routes preparing and interrupted assistant proposals to the dedicated queue', async () => {
    const fixture = recoveryFixture({ workflowRuns: [
      { id: 'assistant-preparing', source: 'assistant' },
      { id: 'assistant-proposal', source: 'assistant' },
      { id: 'action-ready', source: 'poll_outcome' }
    ] });
    await recover(fixture);
    expect(fixture.db.workflowRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      OR: [
        { status: { in: ['preparing', 'awaiting_approval', 'ready', 'running', 'pending'] } },
        { source: 'assistant', status: 'awaiting_input', stateJson: { path: ['continuation', 'question', 'delivered'], equals: false } }
      ]
    }) }));
    expect(fixture.assistantQueue.add).toHaveBeenCalledTimes(2);
    expect(fixture.queue.add).toHaveBeenCalledTimes(1);
  });
  it('does not enqueue jobs when there is no durable work to recover', async () => {
    const fixture = recoveryFixture();

    const result = await recover(fixture);

    expect(result).toEqual({
      pendingOutboxMessages: 0,
      eligibleOutboxMessages: 0,
      openFlowPrompts: 0,
      expiringStandaloneFlowPrompts: 0,
      expiredFlowSessions: 0
    });
    expect(fixture.queue.add).not.toHaveBeenCalled();
    expect(fixture.outboxQueue.add).not.toHaveBeenCalled();
    expect(fixture.db.outboxMessage.count).toHaveBeenCalledWith({
      where: { status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] } }
    });
    expect(fixture.db.flowPrompt.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: FlowPromptStatus.OPEN })
    }));
    expect(fixture.db.flowSession.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: FlowSessionStatus.ACTIVE })
    }));
  });

  it('rebuilds dedicated outbox and general flow queue hints from durable state', async () => {
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    const flowSessionExpiresAt = new Date(Date.now() + 20 * 60_000);
    const fixture = recoveryFixture({
      pendingOutboxMessages: 3,
      eligibleOutboxMessages: 3,
      flowPrompts: [{ id: 'flow-prompt-1', expiresAt }],
      flowSessions: [
        { id: 'flow-session-1', expiresAt: new Date(Date.now() - 5_000) },
        { id: 'flow-session-2', expiresAt: flowSessionExpiresAt }
      ]
    });

    const result = await recover(fixture);

    expect(result).toMatchObject({
      pendingOutboxMessages: 3,
      eligibleOutboxMessages: 3,
      openFlowPrompts: 1,
      expiringStandaloneFlowPrompts: 1,
      expiredFlowSessions: 1
    });
    expect(fixture.outboxQueue.add).toHaveBeenCalledWith(
      OUTBOX_WAKE_JOB_NAME,
      expect.objectContaining({ reason: 'startup-recovery' }),
      expect.objectContaining({
        jobId: 'wake%3Astartup-recovery',
        removeOnComplete: true
      })
    );
    expect(fixture.queue.add).not.toHaveBeenCalledWith(
      'outbox.send',
      expect.anything(),
      expect.anything()
    );
    expect(fixture.queue.add).toHaveBeenCalledWith(
      'flowPrompt.reconcile',
      { type: 'flowPrompt.reconcile', payload: { flowPromptId: 'flow-prompt-1' } },
      expect.objectContaining({ jobId: 'startup%3AflowPrompt.reconcile%3Aflow-prompt-1' })
    );
    expect(fixture.queue.add).toHaveBeenCalledWith(
      'flowPrompt.expire',
      { type: 'flowPrompt.expire', payload: { flowPromptId: 'flow-prompt-1' } },
      expect.objectContaining({
        jobId: `flowPrompt.expire%3Aflow-prompt-1%3A${expiresAt.getTime()}`
      })
    );
    expect(fixture.queue.add).toHaveBeenCalledWith(
      'flowSession.expire',
      { type: 'flowSession.expire', payload: { flowSessionId: 'flow-session-2' } },
      expect.objectContaining({
        jobId: `flowSession.expire%3Aflow-session-2%3A${flowSessionExpiresAt.getTime()}`
      })
    );
  });

  it('schedules the earliest persisted future retry instead of an immediate wake', async () => {
    const nextRetryAt = new Date(Date.now() + 45_000);
    const fixture = recoveryFixture({
      pendingOutboxMessages: 2,
      eligibleOutboxMessages: 0,
      nextRetryAt
    });

    const result = await recover(fixture);

    expect(result).toMatchObject({
      pendingOutboxMessages: 2,
      eligibleOutboxMessages: 0,
      nextOutboxRetryAt: nextRetryAt
    });
    expect(fixture.outboxQueue.add).toHaveBeenCalledWith(
      OUTBOX_WAKE_JOB_NAME,
      expect.objectContaining({ reason: 'startup-recovery:retry' }),
      expect.objectContaining({
        delay: expect.any(Number),
        jobId: `retry%3A${nextRetryAt.getTime()}`
      })
    );
  });

  it('scopes pending outbox recovery to the current runtime binding', async () => {
    const fixture = recoveryFixture({
      pendingOutboxMessages: 1,
      eligibleOutboxMessages: 1,
      runtimeBindingId: 'runtime-1'
    });

    const result = await recover(fixture);

    expect(result.pendingOutboxMessages).toBe(1);
    expect(fixture.db.outboxMessage.count).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      }
    });
    expect(fixture.outbox.countSendable).toHaveBeenCalledWith(expect.any(Date));
    expect(fixture.outboxQueue.add).toHaveBeenCalledTimes(1);
  });

  it('leaves local prompt reconciliation to its owning account runtime', async () => {
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    const genericCurrent = runtimeBoundPromptSubjectType({
      runtimeBindingId: 'runtime-1',
      subjectType: 'GenericPrompt'
    });
    const localCurrent = runtimeBoundPromptSubjectType({
      runtimeBindingId: 'runtime-1',
      subjectType: 'HelpNavigation',
      reconciliation: 'local'
    });
    const genericOther = runtimeBoundPromptSubjectType({
      runtimeBindingId: 'runtime-2',
      subjectType: 'GenericPrompt'
    });
    const fixture = recoveryFixture({
      runtimeBindingId: 'runtime-1',
      flowPrompts: [
        { id: 'generic-current', expiresAt, subjectType: genericCurrent },
        { id: 'local-current', expiresAt, subjectType: localCurrent },
        { id: 'generic-other', expiresAt, subjectType: genericOther }
      ]
    });

    const result = await recover(fixture);

    expect(result.openFlowPrompts).toBe(1);
    const promptJobs = fixture.queue.add.mock.calls.filter(([name]) => name === 'flowPrompt.reconcile');
    expect(promptJobs).not.toHaveLength(0);
    expect(promptJobs.every(([, data]) =>
      (data as { payload: { flowPromptId: string } }).payload.flowPromptId === 'generic-current'
    )).toBe(true);
  });
});

function recoveryFixture(input: {
  pendingOutboxMessages?: number | undefined;
  eligibleOutboxMessages?: number | undefined;
  nextRetryAt?: Date | undefined;
  flowPrompts?: Array<{ id: string; expiresAt: Date; subjectType?: string | undefined }> | undefined;
  flowSessions?: Array<{ id: string; expiresAt: Date }> | undefined;
  runtimeBindingId?: string | undefined;
  workflowRuns?: Array<{ id: string; source: string }> | undefined;
} = {}) {
  const queue = { add: vi.fn().mockResolvedValue(undefined) };
  const assistantQueue = { add: vi.fn().mockResolvedValue(undefined) };
  const outboxQueue = { add: vi.fn().mockResolvedValue(undefined) };
  const outbox = {
    countSendable: vi.fn().mockResolvedValue(input.eligibleOutboxMessages ?? 0),
    nextRetryAt: vi.fn().mockResolvedValue(input.nextRetryAt)
  };
  const flowPrompts = input.flowPrompts ?? [];
  const db = {
    outboxMessage: {
      count: vi.fn().mockResolvedValue(input.pendingOutboxMessages ?? 0)
    },
    flowPrompt: {
      findMany: vi.fn().mockResolvedValue(flowPrompts)
    },
    flowSession: {
      findMany: vi.fn().mockResolvedValue(input.flowSessions ?? [])
    },
    workflowRun: {
      findMany: vi.fn().mockResolvedValue(input.workflowRuns ?? [])
    }
  };
  return { queue, assistantQueue, outboxQueue, outbox, db, runtimeBindingId: input.runtimeBindingId };
}

async function recover(fixture: ReturnType<typeof recoveryFixture>) {
  return recoverStartupJobs(
    fixture.queue as unknown as BotJobQueue,
    fixture.outboxQueue as unknown as OutboxDeliveryQueue,
    fixture.outbox as unknown as Pick<OutboxService, 'countSendable' | 'nextRetryAt'>,
    fixture.db as unknown as PrismaClient,
    fixture.runtimeBindingId,
    fixture.assistantQueue as unknown as BotJobQueue
  );
}
