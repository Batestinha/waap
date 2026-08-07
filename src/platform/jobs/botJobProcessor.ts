import { Worker, type Job } from 'bullmq';
import type { FlowEngine } from '../../adminBot/flows/flowEngine';
import type { AppConfig } from '../config/runtimeConfig';
import { logger } from '../logging/logger';
import type { GroupManager } from '../governance/groups/groupManager';
import type { OutboxService } from '../outbox/outboxService';
import type { TransportAdapter } from '../transport/transportTypes';
import type { ContactCacheService } from '../governance/authz/contactCache';
import type { PluginEventDispatcher } from '../pluginRuntime/runtime/pluginEventDispatcher';
import type { BotJob, JobType } from './jobTypes';
import { createRedisConnection, enqueueJob, getBotQueueName, type BotJobQueue } from './queue';

export const OUTBOX_RETRY_DELAY_MS = 60_000;

export interface BotJobProcessorDeps {
  transport: TransportAdapter;
  outbox: OutboxService;
  queue?: BotJobQueue | undefined;
  flowEngine: FlowEngine;
  groups: GroupManager;
  contacts: ContactCacheService;
  pluginEvents?: PluginEventDispatcher | undefined;
}

export async function processBotJob(job: Job<BotJob, void, JobType>, deps: BotJobProcessorDeps): Promise<void> {
  switch (job.data.type) {
    case 'flowSession.expire':
      await deps.flowEngine.expireSessionIfDue(job.data.payload.flowSessionId);
      break;
    case 'flowPrompt.expire':
      await deps.flowEngine.expirePromptIfDue(job.data.payload.flowPromptId, deps.transport);
      break;
    case 'flowPrompt.reconcile': {
      const results = await deps.flowEngine.reconcilePrompt(job.data.payload.flowPromptId, deps.transport);
      await deps.flowEngine.dispatchPromptObservationResults(results, deps.transport);
      break;
    }
    case 'group.capabilityCheck':
      await deps.groups.snapshotCapabilities(job.data.payload.chatId, deps.transport);
      break;
    case 'contacts.refresh':
      await deps.contacts.refresh(deps.transport);
      break;
    case 'outbox.send': {
      const limit = job.data.payload.limit ?? 25;
      const sent = await deps.outbox.sendPending(deps.transport, limit);
      if (deps.queue) {
        await enqueueOutboxSendIfNeeded(deps.queue, deps.outbox, {
          limit,
          delayMs: sent >= limit ? 0 : OUTBOX_RETRY_DELAY_MS,
          reason: sent >= limit ? 'continue' : 'retry'
        });
      }
      break;
    }
    case 'plugin.job':
      if (!deps.pluginEvents) {
        throw new Error('Plugin job processor is not configured.');
      }
      await deps.pluginEvents.dispatchPluginJob({
        pluginId: job.data.payload.pluginId,
        jobName: job.data.payload.jobName,
        payload: job.data.payload.payload,
        ...(job.data.payload.scopeId ? { scopeId: job.data.payload.scopeId } : {}),
        ...(job.data.payload.groupId ? { groupId: job.data.payload.groupId } : {}),
        ...(job.data.payload.groupWid ? { groupWid: job.data.payload.groupWid } : {}),
        runAt: new Date(job.timestamp)
      });
      break;
  }
}

export function createBotJobWorker(config: AppConfig, deps: BotJobProcessorDeps): Worker<BotJob, void, JobType> {
  const worker = new Worker<BotJob, void, JobType>(
    getBotQueueName(config),
    (job) => processBotJob(job, deps),
    { connection: createRedisConnection(config) }
  );

  worker.on('completed', (job) => logger.info({ jobId: job.id, name: job.name }, 'job completed'));
  worker.on('failed', (job, error) => logger.error({ jobId: job?.id, error }, 'job failed'));
  return worker;
}

export async function enqueueOutboxSendIfNeeded(
  queue: BotJobQueue,
  outbox: Pick<OutboxService, 'countSendable'>,
  input: {
    limit?: number | undefined;
    delayMs?: number | undefined;
    reason: string;
  }
): Promise<number> {
  const remaining = await outbox.countSendable();
  if (remaining <= 0) {
    return remaining;
  }
  const delayMs = input.delayMs ?? 0;
  await enqueueJob(queue, 'outbox.send', { limit: input.limit ?? 25 }, {
    ...(delayMs > 0 ? { delay: delayMs } : {}),
    jobId: outboxRetryJobId(delayMs, Date.now(), input.reason)
  });
  return remaining;
}

function outboxRetryJobId(delayMs: number, nowMs: number, reason = 'retry'): string {
  const normalizedReason = reason.trim().replace(/[^A-Za-z0-9_.-]+/g, '.') || 'retry';
  if (delayMs <= 0) {
    return `outbox.${normalizedReason}:${nowMs}`;
  }
  const retryAtMs = nowMs + delayMs;
  return `outbox.${normalizedReason}:${Math.floor(retryAtMs / OUTBOX_RETRY_DELAY_MS)}`;
}
