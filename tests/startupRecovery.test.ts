import { DecisionPollStatus, OutboxStatus, type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { recoverStartupJobs } from '../src/platform/jobs/startupRecovery';
import type { BotJobQueue } from '../src/platform/jobs/queue';

describe('recoverStartupJobs', () => {
  it('does not enqueue jobs when there is no durable work to recover', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const db = {
      outboxMessage: {
        count: vi.fn().mockResolvedValue(0)
      },
      decisionPoll: {
        findMany: vi.fn().mockResolvedValue([])
      }
    };

    const result = await recoverStartupJobs(queue as unknown as BotJobQueue, db as unknown as PrismaClient);

    expect(result).toEqual({ pendingOutboxMessages: 0, openDecisionPolls: 0 });
    expect(queue.add).not.toHaveBeenCalled();
    expect(db.outboxMessage.count).toHaveBeenCalledWith({
      where: {
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      }
    });
    expect(db.decisionPoll.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: DecisionPollStatus.OPEN
      })
    }));
  });

  it('rebuilds outbox and decision poll queue hints from durable state', async () => {
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const db = {
      outboxMessage: {
        count: vi.fn().mockResolvedValue(3)
      },
      decisionPoll: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'decision-poll-1', expiresAt }
        ])
      }
    };

    const result = await recoverStartupJobs(queue as unknown as BotJobQueue, db as unknown as PrismaClient);

    expect(result).toEqual({ pendingOutboxMessages: 3, openDecisionPolls: 1 });
    expect(queue.add).toHaveBeenCalledWith(
      'outbox.send',
      { type: 'outbox.send', payload: { limit: 25 } },
      expect.objectContaining({ jobId: 'startup:outbox.send' })
    );
    expect(queue.add).toHaveBeenCalledWith(
      'decisionPoll.reconcile',
      { type: 'decisionPoll.reconcile', payload: { decisionPollId: 'decision-poll-1' } },
      expect.objectContaining({ jobId: 'startup:decisionPoll.reconcile:decision-poll-1' })
    );
    expect(queue.add).toHaveBeenCalledWith(
      'decisionPoll.reconcile',
      { type: 'decisionPoll.reconcile', payload: { decisionPollId: 'decision-poll-1' } },
      expect.objectContaining({
        delay: 5_000,
        jobId: 'decisionPoll.reconcile:decision-poll-1:0'
      })
    );
  });
});
