import { FlowPromptStatus, FlowSessionStatus, OutboxStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import {
  scheduleFlowPromptExpirationJob,
  scheduleFlowPromptReconciliationJobs
} from '../../adminBot/flows/flowPromptManager';
import { scheduleFlowSessionExpirationJob } from '../../adminBot/flows/flowEngine';
import { enqueueJob, type BotJobQueue } from './queue';
import {
  enqueueOutboxWake,
  type OutboxDeliveryQueue
} from '../outbox/outboxDeliveryQueue';
import type { OutboxService } from '../outbox/outboxService';
import {
  promptSubjectBelongsToRuntime,
  promptUsesLocalReconciliation
} from '../../adminBot/flows/runtimeBoundPrompt';

export interface StartupRecoveryResult {
  pendingOutboxMessages: number;
  eligibleOutboxMessages: number;
  nextOutboxRetryAt?: Date | undefined;
  openFlowPrompts: number;
  expiringStandaloneFlowPrompts: number;
  expiredFlowSessions: number;
}

export async function recoverStartupJobs(
  queue: BotJobQueue,
  outboxQueue: OutboxDeliveryQueue,
  outbox: Pick<OutboxService, 'countSendable' | 'nextRetryAt'>,
  db: PrismaClient = prisma,
  runtimeBindingId?: string | undefined,
  assistantQueue?: BotJobQueue | undefined
): Promise<StartupRecoveryResult> {
  const now = new Date();
  const [
    pendingOutboxMessages,
    eligibleOutboxMessages,
    nextOutboxRetryAt,
    openFlowPrompts,
    expiringStandaloneFlowPrompts,
    activeFlowSessions
  ] = await Promise.all([
    db.outboxMessage.count({
      where: {
        ...(runtimeBindingId ? { runtimeBindingId } : {}),
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      }
    }),
    outbox.countSendable(now),
    outbox.nextRetryAt(now),
    db.flowPrompt.findMany({
      where: {
          status: FlowPromptStatus.OPEN,
          AND: [{ OR: [{ deliveryRoute: null }, { deliveryRoute: { not: 'assistant' } }] }],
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
    db.flowPrompt.findMany({
      where: {
        flowSessionId: null,
        expiresAt: { not: null },
        OR: [
          { status: { in: [FlowPromptStatus.PENDING_DELIVERY, FlowPromptStatus.OPEN] } },
          {
            status: FlowPromptStatus.EXPIRED,
            expirationNoticeText: { not: null },
            expirationNoticeSentAt: null
          }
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
  const recoverableExpiringFlowPrompts = expiringStandaloneFlowPrompts.filter((flowPrompt) =>
    Boolean(flowPrompt.expiresAt)
    && promptSubjectBelongsToRuntime(flowPrompt.subjectType, runtimeBindingId)
  );

  if (eligibleOutboxMessages > 0) {
    await enqueueOutboxWake(outboxQueue, {
      reason: 'startup-recovery',
      idempotencyKey: 'startup-recovery',
      nowMs: now.getTime()
    });
  } else if (nextOutboxRetryAt) {
    await enqueueOutboxWake(outboxQueue, {
      reason: 'startup-recovery:retry',
      idempotencyKey: 'startup-recovery',
      wakeAt: nextOutboxRetryAt,
      nowMs: now.getTime()
    });
  }

  for (const flowPrompt of recoverableFlowPrompts) {
    await enqueueJob(queue, 'flowPrompt.reconcile', { flowPromptId: flowPrompt.id }, {
      jobId: `startup:flowPrompt.reconcile:${flowPrompt.id}`
    });
    await scheduleFlowPromptReconciliationJobs(queue, flowPrompt.id, flowPrompt.expiresAt ?? undefined);
  }

  for (const flowPrompt of recoverableExpiringFlowPrompts) {
    await scheduleFlowPromptExpirationJob(queue, flowPrompt.id, flowPrompt.expiresAt!);
  }

  for (const flowSession of activeFlowSessions) {
    await scheduleFlowSessionExpirationJob(queue, flowSession.id, flowSession.expiresAt);
  }

  if (db.workflowRun?.findMany) {
    const workflows = await db.workflowRun.findMany({ where: {
      ...(runtimeBindingId ? { runtimeBindingId } : {}), OR: [
        { status: { in: ['preparing', 'awaiting_approval', 'ready', 'running', 'pending'] } },
        { source: 'assistant', status: 'awaiting_input', stateJson: { path: ['continuation', 'question', 'delivered'], equals: false } }
      ]
    }, select: { id: true, source: true } });
    for (const run of workflows) await enqueueJob(run.source === 'assistant' ? assistantQueue ?? queue : queue, 'workflow.reconcile', { runId: run.id }, { jobId: `startup:workflow:${run.id}:${now.getTime()}` });
  }

  return {
    pendingOutboxMessages,
    eligibleOutboxMessages,
    ...(nextOutboxRetryAt ? { nextOutboxRetryAt } : {}),
    openFlowPrompts: recoverableFlowPrompts.length,
    expiringStandaloneFlowPrompts: recoverableExpiringFlowPrompts.length,
    expiredFlowSessions: activeFlowSessions.filter((session) => session.expiresAt < now).length
  };
}
