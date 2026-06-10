import { Worker, type Job } from 'bullmq';
import type { AppConfig } from '../config';
import { logger } from '../logger';
import type { DecisionPollLockDispatcher } from '../features/decisionPolls/decisionPollLockDispatcher';
import type { DecisionPollManager, DecisionPollObservationResult } from '../features/decisionPolls/decisionPollManager';
import type { GalleryManager } from '../features/gallery/galleryManager';
import type { GroupManager } from '../features/groupManager/groupManager';
import type { PollManager } from '../features/polls/pollManager';
import type { OutboxService } from '../outbox/outboxService';
import type { TransportAdapter } from '../wa/transportTypes';
import type { BotJob, JobType } from './jobTypes';
import { createRedisConnection } from './queue';

export interface BotJobProcessorDeps {
  transport: TransportAdapter;
  outbox: OutboxService;
  polls: PollManager;
  decisionPolls: DecisionPollManager;
  decisionPollLocks: DecisionPollLockDispatcher;
  groups: GroupManager;
  gallery: GalleryManager;
}

export async function processBotJob(job: Job<BotJob, void, JobType>, deps: BotJobProcessorDeps): Promise<void> {
  switch (job.data.type) {
    case 'poll.finalize': {
      const finalized = await deps.polls.finalizePoll(job.data.payload.pollId);
      await deps.outbox.enqueue({
        dedupeKey: `poll.finalized:${finalized.pollId}`,
        chatId: finalized.chatId,
        payload: { kind: 'text', text: renderPollResults(finalized.pollId, finalized.results) }
      });
      await deps.outbox.sendPending(deps.transport, 25);
      break;
    }
    case 'decisionPoll.reconcile': {
      const results = await deps.decisionPolls.reconcile(job.data.payload.decisionPollId, deps.transport);
      await dispatchDecisionPollLocks(results, deps);
      break;
    }
    case 'calendar.regenerate':
      logger.info({ scopeId: job.data.payload.scopeId }, 'calendar feeds are generated on request');
      break;
    case 'piwigo.upload': {
      const imageId = await deps.gallery.processUpload(job.data.payload.uploadId);
      logger.info({ uploadId: job.data.payload.uploadId, imageId }, 'Piwigo upload completed');
      break;
    }
    case 'outbox.send':
      await deps.outbox.sendPending(deps.transport, job.data.payload.limit);
      break;
    case 'group.capabilityCheck':
      await deps.groups.snapshotCapabilities(job.data.payload.chatId, deps.transport);
      break;
  }
}

export function createBotJobWorker(config: AppConfig, deps: BotJobProcessorDeps): Worker<BotJob, void, JobType> {
  const worker = new Worker<BotJob, void, JobType>(
    'bot-jobs',
    (job) => processBotJob(job, deps),
    { connection: createRedisConnection(config) }
  );

  worker.on('completed', (job) => logger.info({ jobId: job.id, name: job.name }, 'job completed'));
  worker.on('failed', (job, error) => logger.error({ jobId: job?.id, error }, 'job failed'));
  return worker;
}

async function dispatchDecisionPollLocks(
  results: DecisionPollObservationResult[],
  deps: Pick<BotJobProcessorDeps, 'decisionPollLocks' | 'transport'>
): Promise<void> {
  for (const result of results) {
    if (result.handled && result.locked) {
      await deps.decisionPollLocks.dispatch(result.lock, deps.transport);
    }
  }
}

function renderPollResults(pollId: string, results: Record<string, number>): string {
  const lines = Object.entries(results)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([option, count]) => `${option}: ${count}`);
  return [`Poll finalized: ${pollId}`, ...(lines.length > 0 ? lines : ['No votes recorded.'])].join('\n');
}
