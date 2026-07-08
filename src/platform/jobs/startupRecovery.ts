import { FlowPromptStatus, FlowSessionStatus, OutboxStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import {
  scheduleFlowPromptReconciliationJobs
} from '../../adminBot/flows/flowPromptManager';
import { enqueueJob, type BotJobQueue } from './queue';

export interface StartupRecoveryResult {
  pendingOutboxMessages: number;
  openFlowPrompts: number;
  expiredFlowSessions: number;
}

export async function recoverStartupJobs(
  queue: BotJobQueue,
  db: PrismaClient = prisma
): Promise<StartupRecoveryResult> {
  const now = new Date();
  const [pendingOutboxMessages, openFlowPrompts, expiredFlowSessions] = await Promise.all([
    db.outboxMessage.count({
      where: {
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      }
    }),
    db.flowPrompt.findMany({
      where: {
        status: FlowPromptStatus.OPEN,
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } }
        ]
      },
      select: {
        id: true,
        expiresAt: true
      }
    }),
    db.flowSession.updateMany({
      where: {
        status: FlowSessionStatus.ACTIVE,
        expiresAt: { lt: now }
      },
      data: {
        status: FlowSessionStatus.EXPIRED
      }
    })
  ]);

  if (pendingOutboxMessages > 0) {
    await enqueueJob(queue, 'outbox.send', { limit: 25 }, {
      jobId: 'startup:outbox.send'
    });
  }

  for (const flowPrompt of openFlowPrompts) {
    await enqueueJob(queue, 'flowPrompt.reconcile', { flowPromptId: flowPrompt.id }, {
      jobId: `startup:flowPrompt.reconcile:${flowPrompt.id}`
    });
    await scheduleFlowPromptReconciliationJobs(queue, flowPrompt.id, flowPrompt.expiresAt ?? undefined);
  }

  return {
    pendingOutboxMessages,
    openFlowPrompts: openFlowPrompts.length,
    expiredFlowSessions: expiredFlowSessions.count
  };
}
