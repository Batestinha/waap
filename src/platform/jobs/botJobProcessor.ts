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
        const remaining = await deps.outbox.countSendable();
        if (remaining > 0) {
          const retryDelay = sent >= limit ? 0 : OUTBOX_RETRY_DELAY_MS;
          await enqueueJob(deps.queue, 'outbox.send', { limit }, {
            ...(retryDelay > 0 ? { delay: retryDelay } : {}),
            jobId: outboxRetryJobId(retryDelay, Date.now())
          });
        }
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

function outboxRetryJobId(delayMs: number, nowMs: number): string {
  if (delayMs <= 0) {
    return `outbox.continue:${nowMs}`;
  }
  const retryAtMs = nowMs + delayMs;
  return `outbox.retry:${Math.floor(retryAtMs / OUTBOX_RETRY_DELAY_MS)}`;
}
