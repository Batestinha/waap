import { statisticsContext } from '../statistics/context';
import { recordStatistic, statisticsTrafficFor } from '../statistics/runtime';
import { loggableError } from '../logging/errorDetails';
import { DelayedError, Worker, type Job } from 'bullmq';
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
import { createRedisConnection, getBotQueueName, JOB_PRIORITIES } from './queue';
import { commandConversationExecution } from '../../adminBot/router/commandConversation';

export interface BotJobProcessorDeps {
  prepareLanguageRevision?: ((revisionId: string) => Promise<void>) | undefined;
  transport: TransportAdapter;
  outboxQueue: OutboxDeliveryQueue;
  flowEngine: FlowEngine;
  groups: GroupManager;
  contacts: ContactCacheService;
  pluginEvents?: PluginEventDispatcher | undefined;
  interactiveMessageActive?: (() => boolean) | undefined;
}

export async function processBotJob(job: Job<BotJob, void, JobType>, deps: BotJobProcessorDeps): Promise<void> {
  switch (job.data.type) {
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
        ...(payload.scopeId ? { scopeId: payload.scopeId } : {}),
        ...(payload.groupId ? { groupId: payload.groupId } : {}),
        ...(payload.groupWid ? { groupWid: payload.groupWid } : {}),
        ...(payload.groupWid && !payload.commandConversation && job.id && deps.flowEngine.workflowRuntimeBindingId ? {
          queuedJob: { id: job.id, timestamp: job.timestamp, bindingId: deps.flowEngine.workflowRuntimeBindingId }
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

/** A job gives up on WhatsApp's group rate limit after this long and then counts as failed like any other. */
const RATE_LIMIT_WAIT_MAX_MS = 6 * 3_600_000;
const RATE_LIMIT_FALLBACK_MS = 60_000;
const RATE_LIMIT_JITTER_MS = 5_000;

/**
 * 12-03: WABP, not each plugin, waits out WhatsApp's rate limit on group operations. A job that ran into it goes back
 * until the account's pause ends, without using one of its attempts (BullMQ's own retries after 5 and 10 seconds would
 * all land inside a 60-second pause, and the work was lost). Only for group operations WhatsApp refused or the host held back:
 * when the outcome is unknown, or the sender asked for a single try, the job fails as before.
 */
export function rateLimitRetryAt(job: Pick<Job<BotJob, void, JobType>, 'opts' | 'timestamp' | 'data'>, error: unknown, now = Date.now(),
  random: () => number = Math.random): number | undefined {
  // 12-09: a deferred plugin action waits as long as the pace (or WhatsApp) says, for any action it holds; its replay
  // gives up after DEFERRED_ACTION_MAX_AGE_MS on its own.
  if (job.data?.type === 'plugin.deferredAction') {
    const refused = paceRefusal(error, now);
    return refused ? Math.max(refused.retryAt, now) + 1_000 + Math.floor(random() * RATE_LIMIT_JITTER_MS) : undefined;
  }
  const limit = findTransportRateLimitError(error);
  if (!limit || limit.outcome === 'unknown') return undefined;
  const policy = (TRANSPORT_GROUP_CONTROL_POLICIES as Record<string, { lane: string } | undefined>)[limit.method];
  if (policy?.lane !== 'group_control') return undefined;
  if ((job.opts.attempts ?? 1) < 2) return undefined;
  if (now - job.timestamp - (job.opts.delay ?? 0) > RATE_LIMIT_WAIT_MAX_MS) return undefined;
  const until = limit.retryAt?.getTime() ?? now + (limit.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS);
  return Math.max(until, now) + 1_000 + Math.floor(random() * RATE_LIMIT_JITTER_MS);
}

export function createBotJobWorker(config: AppConfig, deps: BotJobProcessorDeps, queueName = getBotQueueName(config)): Worker<BotJob, void, JobType> {
  let interactiveActive = 0;
  let maintenanceActive = 0;
  const worker = new Worker<BotJob, void, JobType>(
    queueName,
    async (job, token) => {
      const maintenance = job.opts.priority === JOB_PRIORITIES.maintenance;
      if (maintenance && (interactiveActive > 0 || maintenanceActive > 0 || deps.interactiveMessageActive?.())) {
        // Leave one worker slot available for a new human continuation even
        // while an older maintenance task is in flight.
        await job.moveToDelayed(Date.now() + 2_000, token);
        throw new DelayedError();
      }
      if (maintenance) maintenanceActive += 1;
      else interactiveActive += 1;
      try {
        const chat = job.data.type === 'plugin.job' || job.data.type === 'plugin.deferredAction' ? job.data.payload.groupWid ?? '' :
          job.data.type === 'group.capabilityCheck' ? job.data.payload.chatId : '';
        const traffic = job.data.statisticsTraffic ?? await statisticsTrafficFor(config.RUNTIME_BINDING_ID, chat);
        await statisticsContext.run(traffic, async () => {
          const key = JSON.stringify([queueName, job.id, job.timestamp, job.attemptsMade]);
          try {
            await processBotJob(job, deps);
          } catch (error) {
            const retryAt = rateLimitRetryAt(job, error);
            if (retryAt !== undefined) {
              logger.info({ jobId: job.id, name: job.name, method: findTransportRateLimitError(error)?.method, retryAt: new Date(retryAt).toISOString() },
                'Job waits for the account’s pace or WhatsApp’s rate limit');
              await job.moveToDelayed(retryAt, token);
              throw new DelayedError();
            }
            const metric = job.attemptsMade + 1 < (job.opts.attempts ?? 1) ? 'jobs.retry' : 'jobs.failed';
            await recordStatistic(config.RUNTIME_BINDING_ID, chat, metric, key, job.name);
            throw error;
          }
          await recordStatistic(config.RUNTIME_BINDING_ID, chat, 'jobs.completed', key, job.name);
        });
      } finally {
        if (maintenance) maintenanceActive -= 1;
        else interactiveActive -= 1;
      }
    },
    { connection: createRedisConnection(config), concurrency: 2 }
  );

  worker.on('active', (job) => logger.info({
    jobId: job.id,
    name: job.name,
    priority: job.opts.priority,
    queuedMs: Date.now() - job.timestamp
  }, 'job started'));
  worker.on('completed', (job) => logger.info({
    jobId: job.id,
    name: job.name,
    durationMs: job.processedOn ? Date.now() - job.processedOn : undefined
  }, 'job completed'));
  worker.on('failed', (job, error) => logger.error({
    jobId: job?.id,
    durationMs: job?.processedOn ? Date.now() - job.processedOn : undefined,
    error: loggableError(error)
  }, 'job failed'));
  return worker;
}
