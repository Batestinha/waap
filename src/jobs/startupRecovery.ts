import { DecisionPollStatus, OutboxStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import {
  scheduleDecisionPollReconciliationJobs
} from '../core/decisionPolls/decisionPollManager';
import { enqueueJob, type BotJobQueue } from './queue';

export interface StartupRecoveryResult {
  pendingOutboxMessages: number;
  openDecisionPolls: number;
}

export async function recoverStartupJobs(
  queue: BotJobQueue,
  db: PrismaClient = prisma
): Promise<StartupRecoveryResult> {
  const now = new Date();
  const [pendingOutboxMessages, openDecisionPolls] = await Promise.all([
    db.outboxMessage.count({
      where: {
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      }
    }),
    db.decisionPoll.findMany({
      where: {
        status: DecisionPollStatus.OPEN,
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } }
        ]
      },
      select: {
        id: true,
        expiresAt: true
      }
    })
  ]);

  if (pendingOutboxMessages > 0) {
    await enqueueJob(queue, 'outbox.send', { limit: 25 }, {
      jobId: 'startup:outbox.send'
    });
  }

  for (const decisionPoll of openDecisionPolls) {
    await enqueueJob(queue, 'decisionPoll.reconcile', { decisionPollId: decisionPoll.id }, {
      jobId: `startup:decisionPoll.reconcile:${decisionPoll.id}`
    });
    await scheduleDecisionPollReconciliationJobs(queue, decisionPoll.id, decisionPoll.expiresAt ?? undefined);
  }

  return {
    pendingOutboxMessages,
    openDecisionPolls: openDecisionPolls.length
  };
}
