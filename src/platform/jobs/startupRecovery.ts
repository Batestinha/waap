import { FlowPromptStatus, FlowSessionStatus, OutboxStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import {
  scheduleFlowPromptReconciliationJobs
} from '../../adminBot/flows/flowPromptManager';
import { scheduleFlowSessionExpirationJob } from '../../adminBot/flows/flowEngine';
import { enqueueJob, type BotJobQueue } from './queue';
import {
  promptSubjectBelongsToRuntime,
  promptUsesLocalReconciliation
} from '../../adminBot/flows/runtimeBoundPrompt';

export interface StartupRecoveryResult {
  pendingOutboxMessages: number;
  openFlowPrompts: number;
  expiredFlowSessions: number;
}

export async function recoverStartupJobs(
  queue: BotJobQueue,
  db: PrismaClient = prisma,
  runtimeBindingId?: string | undefined
): Promise<StartupRecoveryResult> {
  const now = new Date();
  const [pendingOutboxMessages, openFlowPrompts, activeFlowSessions] = await Promise.all([
    db.outboxMessage.count({
      where: {
        ...(runtimeBindingId ? { runtimeBindingId } : {}),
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
        expiresAt: true,
        subjectType: true
      }
    }),
    db.flowSession.findMany({
      where: {
        status: FlowSessionStatus.ACTIVE
      },
      select: {
        id: true,
        expiresAt: true
      }
    })
  ]);
  const recoverableFlowPrompts = openFlowPrompts.filter((flowPrompt) =>
    promptSubjectBelongsToRuntime(flowPrompt.subjectType, runtimeBindingId) &&
    !promptUsesLocalReconciliation(flowPrompt.subjectType)
  );

  if (pendingOutboxMessages > 0) {
    await enqueueJob(queue, 'outbox.send', { limit: 25 }, {
      jobId: 'startup:outbox.send'
    });
  }

  for (const flowPrompt of recoverableFlowPrompts) {
    await enqueueJob(queue, 'flowPrompt.reconcile', { flowPromptId: flowPrompt.id }, {
      jobId: `startup:flowPrompt.reconcile:${flowPrompt.id}`
    });
    await scheduleFlowPromptReconciliationJobs(queue, flowPrompt.id, flowPrompt.expiresAt ?? undefined);
  }

  for (const flowSession of activeFlowSessions) {
    await scheduleFlowSessionExpirationJob(queue, flowSession.id, flowSession.expiresAt);
  }

  return {
    pendingOutboxMessages,
    openFlowPrompts: recoverableFlowPrompts.length,
    expiredFlowSessions: activeFlowSessions.filter((session) => session.expiresAt < now).length
  };
}
