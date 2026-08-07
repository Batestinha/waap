import { FlowPromptStatus, FlowSessionStatus, OutboxStatus, type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { recoverStartupJobs } from '../src/platform/jobs/startupRecovery';
import type { BotJobQueue } from '../src/platform/jobs/queue';
import { runtimeBoundPromptSubjectType } from '../src/adminBot/flows/runtimeBoundPrompt';

describe('recoverStartupJobs', () => {
  it('does not enqueue jobs when there is no durable work to recover', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const db = {
      outboxMessage: {
        count: vi.fn().mockResolvedValue(0)
      },
      flowPrompt: {
        findMany: vi.fn().mockResolvedValue([])
      },
      flowSession: {
        findMany: vi.fn().mockResolvedValue([])
      }
    };

    const result = await recoverStartupJobs(queue as unknown as BotJobQueue, db as unknown as PrismaClient);

    expect(result).toEqual({
      pendingOutboxMessages: 0,
      openFlowPrompts: 0,
      expiringStandaloneFlowPrompts: 0,
      expiredFlowSessions: 0
    });
    expect(queue.add).not.toHaveBeenCalled();
    expect(db.outboxMessage.count).toHaveBeenCalledWith({
      where: {
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      }
    });
    expect(db.flowPrompt.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: FlowPromptStatus.OPEN
      })
    }));
    expect(db.flowSession.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: FlowSessionStatus.ACTIVE
      })
    }));
  });

  it('rebuilds outbox and flow prompt queue hints from durable state', async () => {
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    const flowSessionExpiresAt = new Date(Date.now() + 20 * 60_000);
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const db = {
      outboxMessage: {
        count: vi.fn().mockResolvedValue(3)
      },
      flowPrompt: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'flow-prompt-1', expiresAt }
        ])
      },
      flowSession: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'flow-session-1', expiresAt: new Date(Date.now() - 5_000) },
          { id: 'flow-session-2', expiresAt: flowSessionExpiresAt }
        ])
      }
    };

    const result = await recoverStartupJobs(queue as unknown as BotJobQueue, db as unknown as PrismaClient);

    expect(result).toEqual({
      pendingOutboxMessages: 3,
      openFlowPrompts: 1,
      expiringStandaloneFlowPrompts: 1,
      expiredFlowSessions: 1
    });
    expect(queue.add).toHaveBeenCalledWith(
      'outbox.send',
      { type: 'outbox.send', payload: { limit: 25 } },
      expect.objectContaining({ jobId: 'startup%3Aoutbox.send' })
    );
    expect(queue.add).toHaveBeenCalledWith(
      'flowPrompt.reconcile',
      { type: 'flowPrompt.reconcile', payload: { flowPromptId: 'flow-prompt-1' } },
      expect.objectContaining({ jobId: 'startup%3AflowPrompt.reconcile%3Aflow-prompt-1' })
    );
    expect(queue.add).toHaveBeenCalledWith(
      'flowPrompt.reconcile',
      { type: 'flowPrompt.reconcile', payload: { flowPromptId: 'flow-prompt-1' } },
      expect.objectContaining({
        delay: 5_000,
        jobId: 'flowPrompt.reconcile%3Aflow-prompt-1%3A0'
      })
    );
    expect(queue.add).toHaveBeenCalledWith(
      'flowPrompt.expire',
      { type: 'flowPrompt.expire', payload: { flowPromptId: 'flow-prompt-1' } },
      expect.objectContaining({
        jobId: `flowPrompt.expire%3Aflow-prompt-1%3A${expiresAt.getTime()}`
      })
    );
    expect(queue.add).toHaveBeenCalledWith(
      'flowSession.expire',
      { type: 'flowSession.expire', payload: { flowSessionId: 'flow-session-1' } },
      expect.objectContaining({
        delay: 0,
        jobId: expect.stringMatching(/^flowSession\.expire%3Aflow-session-1%3A/)
      })
    );
    expect(queue.add).toHaveBeenCalledWith(
      'flowSession.expire',
      { type: 'flowSession.expire', payload: { flowSessionId: 'flow-session-2' } },
      expect.objectContaining({
        jobId: `flowSession.expire%3Aflow-session-2%3A${flowSessionExpiresAt.getTime()}`
      })
    );
  });

  it('counts pending outbox rows for the current runtime binding only', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const db = {
      outboxMessage: {
        count: vi.fn().mockResolvedValue(1)
      },
      flowPrompt: {
        findMany: vi.fn().mockResolvedValue([])
      },
      flowSession: {
        findMany: vi.fn().mockResolvedValue([])
      }
    };

    const result = await recoverStartupJobs(queue as unknown as BotJobQueue, db as unknown as PrismaClient, 'runtime-1');

    expect(result.pendingOutboxMessages).toBe(1);
    expect(db.outboxMessage.count).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      }
    });
    expect(queue.add).toHaveBeenCalledWith(
      'outbox.send',
      { type: 'outbox.send', payload: { limit: 25 } },
      expect.objectContaining({ jobId: 'startup%3Aoutbox.send' })
    );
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
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const db = {
      outboxMessage: { count: vi.fn().mockResolvedValue(0) },
      flowPrompt: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'generic-current', expiresAt, subjectType: genericCurrent },
          { id: 'local-current', expiresAt, subjectType: localCurrent },
          { id: 'generic-other', expiresAt, subjectType: genericOther }
        ])
      },
      flowSession: { findMany: vi.fn().mockResolvedValue([]) }
    };

    const result = await recoverStartupJobs(
      queue as unknown as BotJobQueue,
      db as unknown as PrismaClient,
      'runtime-1'
    );

    expect(result.openFlowPrompts).toBe(1);
    const promptJobs = queue.add.mock.calls.filter(([name]) => name === 'flowPrompt.reconcile');
    expect(promptJobs).not.toHaveLength(0);
    expect(promptJobs.every(([, data]) =>
      (data as { payload: { flowPromptId: string } }).payload.flowPromptId === 'generic-current'
    )).toBe(true);
  });
});
