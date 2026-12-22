import { statisticsContext } from '../statistics/context';
import { recordStatistic, statisticsTrafficFor } from '../statistics/runtime';
import { loggableError } from '../logging/errorDetails';
import { deferJob, runJobStep, startDurableWorker, type QueuedJob } from './durableQueue';
import type { FlowEngine } from '../../adminBot/flows/flowEngine';
import type { AppConfig } from '../config/runtimeConfig';
import { logger } from '../logging/logger';
import type { GroupManager } from '../governance/groups/groupManager';
import { enqueueOutboxWake, type OutboxDeliveryQueue } from '../outbox/outboxDeliveryQueue';
import type { TransportAdapter } from '../transport/transportTypes';
import { TRANSPORT_GROUP_CONTROL_POLICIES } from '../transport/groupControlGovernor';
import { findTransportRateLimitError } from '../transport/transportErrors';
import { paceRefusal } from '../transport/paceRefusal';
import type { ContactCacheService } from '../governance/authz/contactCache';
import type { PluginEventDispatcher } from '../pluginRuntime/runtime/pluginEventDispatcher';
import type { BotJob, JobType } from './jobTypes';
import { createAssistantContinuationQueue, createJobQueue, type BotJobQueue } from './queue';
import { commandConversationExecution } from '../../adminBot/router/commandConversation';

export interface BotJobProcessorDeps {
  assistCrew?: ((requestId: string) => Promise<void>) | undefined;
  recoverHistory?: (job: import('../chatArchive/historyRecovery').RecoveryJob) => Promise<void>;
  prepareLanguageRevision?: ((revisionId: string) => Promise<void>) | undefined;
  transport: TransportAdapter;
  outboxQueue: OutboxDeliveryQueue;
  flowEngine: FlowEngine;
  groups: GroupManager;
  contacts: ContactCacheService;
  pluginEvents?: PluginEventDispatcher | undefined;
  interactiveMessageActive?: (() => boolean) | undefined;
}

export type BotQueuedJob = QueuedJob<BotJob, JobType>;

export async function processBotJob(job: BotQueuedJob, deps: BotJobProcessorDeps): Promise<void> {
  switch (job.data.type) {
    case 'archive.recover':
      if (!deps.recoverHistory) throw new Error('Archive recovery worker unavailable');
      await deps.recoverHistory(job.data.payload);
      break;
    case 'languagePack.prepare':
      if (!deps.prepareLanguageRevision) throw new Error('Language pack worker unavailable');
      await deps.prepareLanguageRevision(job.data.payload.revisionId);
      break;
    case 'workflow.reconcile':
      logger.info({
        stage: 'queue', workflowId: job.data.payload.runId,
        durationMs: Math.max(0, Date.now() - job.timestamp - (job.opts.delay ?? 0))
      }, 'Workflow queue wait completed');
      await deps.flowEngine.reconcileWorkflowRun(job.data.payload.runId, job.data.payload.expectRevision);
      break;
    case 'flowSession.expire':
      await deps.flowEngine.expireSessionIfDue(job.data.payload.flowSessionId);
      break;
    case 'flowSession.complete':
      await deps.flowEngine.deliverCompletion(job.data.payload.flowSessionId);
      return;
    case 'flowPrompt.expire':
      await deps.flowEngine.expirePromptIfDue(job.data.payload.flowPromptId, deps.transport);
      break;
    case 'flowPrompt.reconcile': {
      const results = await deps.flowEngine.reconcilePrompt(job.data.payload.flowPromptId, deps.transport);
      await deps.flowEngine.dispatchPromptObservationResults(results, deps.transport);
      break;
    }
    case 'eventAnnouncement.sync':
      await deps.flowEngine.syncEventAnnouncement(job.data.payload.eventId, deps.transport);
      break;
    case 'group.communityChild':
      await deps.groups.governCrewChild(job.data.payload);
      break;
    case 'crew.assist':
      if (!deps.assistCrew) throw new Error('Crew assistance requires the account runtime.');
      await deps.assistCrew(job.data.payload.requestId);
      break;
    case 'group.capabilityCheck':
      await deps.groups.snapshotCapabilities(job.data.payload.chatId, deps.transport);
      break;
    case 'contacts.refresh':
      await deps.contacts.refresh(deps.transport);
      break;
    case 'outbox.send': {
      await enqueueOutboxWake(deps.outboxQueue, {
        reason: 'legacy-general-queue-forward',
        idempotencyKey: `legacy:${job.id ?? job.timestamp}`
      });
      logger.info({
        generalJobId: job.id,
        legacyLimit: job.data.payload.limit,
        outboxQueueName: deps.outboxQueue.name
      }, 'Forwarded legacy outbox job to the dedicated delivery queue');
      break;
    }
    case 'plugin.job': {
      if (!deps.pluginEvents) {
        throw new Error('Plugin job processor is not configured.');
      }
      const payload = job.data.payload;
      const dispatch = () => deps.pluginEvents!.dispatchPluginJob({
        pluginId: payload.pluginId,
        jobName: payload.jobName,
        payload: payload.payload,
        ...(payload.unitId ? { unitId: payload.unitId } : {}),
        ...(payload.groupId ? { groupId: payload.groupId } : {}),
        ...(payload.groupWid ? { groupWid: payload.groupWid } : {}),
        ...(payload.groupWid && !payload.commandConversation && job.id && deps.flowEngine.workflowRuntimeBindingId ? {
          queuedJob: { assistance: payload.assistance, id: job.id, timestamp: job.timestamp, bindingId: deps.flowEngine.workflowRuntimeBindingId }
        } : {}),
        runAt: new Date(job.timestamp)
      });
      const queuedConversation = payload.commandConversation;
      if (queuedConversation) {
        if (queuedConversation.runtimeBindingId !== deps.flowEngine.workflowRuntimeBindingId) {
          throw new Error('Plugin job command conversation belongs to another runtime.');
        }
        await deps.flowEngine.commandConversations.ensure(queuedConversation);
        const conversation = await deps.flowEngine.commandConversations.load(queuedConversation.id, deps.flowEngine.workflowRuntimeBindingId);
        if (!conversation) throw new Error('Plugin job command conversation is unavailable.');
        await commandConversationExecution.run(conversation, dispatch);
      } else await dispatch();
      break;
    }
    case 'plugin.deferredAction': {
      if (!deps.pluginEvents) {
        throw new Error('Plugin job processor is not configured.');
      }
      await deps.pluginEvents.replayDeferredAction(job.data.payload);
      break;
    }
  }
}

/** Backoff when a provider refusal carries no retry time. */
const RATE_LIMIT_FALLBACK_MS = 60_000;
const RATE_LIMIT_JITTER_MS = 5_000;

/**
 * 12-03: WABP, not each plugin, waits out WhatsApp's rate limit on group operations. A job that ran into it goes back
 * until the account's pause ends, without using one of its attempts (BullMQ's own retries after 5 and 10 seconds would
 * all land inside a 60-second pause, and the work was lost). Only for group operations WhatsApp refused or the host held back:
 * when the outcome is unknown, or the sender asked for a single try, the job fails as before.
 */
export function rateLimitRetryAt(job: Pick<BotQueuedJob, 'opts' | 'timestamp' | 'data'>, error: unknown, now = Date.now(),
  random: () => number = Math.random): number | undefined {
  // 12-09: a deferred plugin action waits as long as the pace (or WhatsApp) says, for any action it holds; its replay
  // checks current authorization and supersession.
  if (job.data?.type === 'plugin.deferredAction') {
    const refused = paceRefusal(error, now);
    return refused ? Math.max(refused.retryAt, now) + 1_000 + Math.floor(random() * RATE_LIMIT_JITTER_MS) : undefined;
  }
  const limit = findTransportRateLimitError(error);
  if (!limit || limit.outcome === 'unknown') return undefined;
  const policy = (TRANSPORT_GROUP_CONTROL_POLICIES as Record<string, { lane: string } | undefined>)[limit.method];
  if (policy?.lane !== 'group_control') return undefined;
  if ((job.opts.attempts ?? 1) < 2) return undefined;
  const until = limit.retryAt?.getTime() ?? now + (limit.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS);
  return Math.max(until, now) + 1_000 + Math.floor(random() * RATE_LIMIT_JITTER_MS);
}

/**
 * Runs the bot's jobs (12-13: on DBOS, see durableQueue.ts). Two at a time; maintenance work runs on its own lane,
 * one at a time and only while no interactive work runs. A job a rate limit or the pace held back is added again
 * for when it may run, without using one of its attempts.
 */
export async function createBotJobWorker(config: AppConfig, deps: BotJobProcessorDeps, lane: 'bot' | 'assistant' = 'bot'): Promise<{ close(): Promise<void>; readonly name: string }> {
  const queue: BotJobQueue = lane === 'assistant' ? createAssistantContinuationQueue(config) : createJobQueue(config);
  const queueName = queue.name;
  const worker = await startDurableWorker(queue, async (job) => {
    const botJob = job as BotQueuedJob;
    const started = Date.now();
    logger.info({ jobId: job.id, name: job.name, priority: job.opts.priority, queuedMs: started - job.timestamp - job.delay }, 'job started');
    const chat = botJob.data.type === 'plugin.job' || botJob.data.type === 'plugin.deferredAction' ? botJob.data.payload.groupWid ?? '' :
      botJob.data.type === 'archive.recover' && botJob.data.payload.kind === 'repair' ? botJob.data.payload.chatId :
      botJob.data.type === 'group.capabilityCheck' ? botJob.data.payload.chatId : '';
    try {
      const outcome = await runJobStep(job, async (attempt) => {
        const traffic = botJob.data.statisticsTraffic ?? await statisticsTrafficFor(config.RUNTIME_BINDING_ID, chat);
        return statisticsContext.run(traffic, async () => {
          const key = JSON.stringify([queueName, job.id, job.timestamp, attempt - 1]);
          try {
            await processBotJob(botJob, deps);
          } catch (error) {
            const retryAt = rateLimitRetryAt(botJob, error);
            if (retryAt !== undefined) {
              logger.info({ jobId: job.id, name: job.name, method: findTransportRateLimitError(error)?.method, retryAt: new Date(retryAt).toISOString() },
                'Job waits for the account’s pace or WhatsApp’s rate limit');
              return { retryAt };
            }
            const metric = attempt < (job.opts.attempts ?? 1) ? 'jobs.retry' : 'jobs.failed';
            await recordStatistic(config.RUNTIME_BINDING_ID, chat, metric, key, job.name);
            throw error;
          }
          await recordStatistic(config.RUNTIME_BINDING_ID, chat, 'jobs.completed', key, job.name);
          return {};
        });
      });
      if (outcome.retryAt !== undefined) {
        await deferJob(queue, job, outcome.retryAt);
        return;
      }
      logger.info({ jobId: job.id, name: job.name, durationMs: Date.now() - started }, 'job completed');
    } catch (error) {
      logger.error({ jobId: job.id, durationMs: Date.now() - started, error: loggableError(error) }, 'job failed');
      throw error;
    }
  }, lane === 'assistant'
    ? { concurrency: 2, pollMs: 1_000 }
    : { concurrency: 2, pollMs: 500, maintenance: { pollMs: 5_000 }, interactiveActive: deps.interactiveMessageActive });
  return { close: () => worker.close(), name: queueName };
}
