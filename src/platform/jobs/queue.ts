import { statisticsOrigin } from '../statistics/context';
import { Queue, type ConnectionOptions, type JobsOptions } from 'bullmq';
import { queuedJobPluginId } from '../pluginRuntime/manager/retiredPluginAliases';
import type { AppConfig } from '../config/runtimeConfig';
import type { BotJob, JobType } from './jobTypes';
import { commandConversationExecution } from '../../adminBot/router/commandConversation';

export type BotJobQueue = Queue<BotJob, void, JobType>;

export type JobExecutionClass = 'interactive' | 'maintenance';
export const JOB_PRIORITIES = { interactive: 1, maintenance: 10 } as const;

const queueNamePrefix = 'bot-jobs';

export function createRedisConnection(config: Pick<AppConfig, 'REDIS_URL'>): ConnectionOptions {
  const url = new URL(config.REDIS_URL);
  const db = url.pathname.length > 1 ? Number(url.pathname.slice(1)) : undefined;
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    maxRetriesPerRequest: null,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(Number.isInteger(db) ? { db } : {})
  } as ConnectionOptions;
}

export function createJobQueue(config: AppConfig): BotJobQueue {
  return new Queue<BotJob>(getBotQueueName(config), {
    connection: createRedisConnection(config)
  }) as BotJobQueue;
}

/** Assistant continuations require the account runtime's command and tool registries. */
export function createAssistantContinuationQueue(config: AppConfig): BotJobQueue {
  return new Queue<BotJob>(`${getBotQueueName(config)}.assistant`, { connection: createRedisConnection(config) }) as BotJobQueue;
}

export function getBotQueueName(config: Pick<AppConfig, 'RUNTIME_BINDING_ID'>): string {
  const instanceId = config.RUNTIME_BINDING_ID.trim().replace(/[^A-Za-z0-9_.-]+/g, '.').replace(/^\.+|\.+$/g, '');
  return `${queueNamePrefix}.${instanceId || 'default'}`;
}

export function normalizeBullMqJobId(jobId: string): string {
  return jobId.replace(/%/g, '%25').replace(/:/g, '%3A');
}

export async function enqueueJob<T extends JobType>(
  queue: BotJobQueue,
  type: T,
  payload: BotJob<T>['payload'],
  options: JobsOptions = {},
  envelope: { workKey?: string | undefined } = {}
): Promise<void> {
  const queueOptions = normalizeJobOptions(options);
  const traffic = statisticsOrigin();
  await queue.add(type, { type, payload, ...(traffic ? { statisticsTraffic: traffic } : {}),
    ...(envelope.workKey ? { workKey: envelope.workKey } : {}) } as BotJob<T>, {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: 100,
    removeOnFail: 500,
    priority: type === 'contacts.refresh' || type === 'group.capabilityCheck'
      ? JOB_PRIORITIES.maintenance
      : JOB_PRIORITIES.interactive,
    ...queueOptions
  });
}

export async function enqueuePluginJob(
  queue: BotJobQueue,
  input: {
    pluginId: string;
    jobName: string;
    executionClass?: JobExecutionClass | undefined;
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    payload: unknown;
    runAt?: Date | undefined;
    delayMs?: number | undefined;
    dedupeKey?: string | undefined;
    replaceRetainedTerminalJob?: boolean | undefined;
  }
): Promise<void> {
  const delay = input.runAt
    ? Math.max(0, input.runAt.getTime() - Date.now())
    : input.delayMs;
  if (input.replaceRetainedTerminalJob && input.dedupeKey) {
    const jobId = normalizeBullMqJobId(input.dedupeKey);
    const retainedJob = await queue.getJob(jobId);
    if (retainedJob) {
      const state = await retainedJob.getState();
      if (state === 'completed' || state === 'failed') {
        // A concurrent sweep may already have removed or replaced this job.
        // BullMQ's stable job ID makes the following add idempotent either way.
        await queue.remove(jobId);
      } else if (state !== 'unknown') {
        return;
      }
    }
  }
  await enqueueJob(queue, 'plugin.job', {
    // A job a classified command enqueues keeps its conversation through delays and child jobs.
    ...(commandConversationExecution.getStore() ? { commandConversation: commandConversationExecution.getStore() } : {}),
    // Keep queued work readable by the pre-cutover worker throughout the rollback window.
    pluginId: queuedJobPluginId(input.pluginId, input.jobName),
    jobName: input.jobName,
    ...(input.scopeId ? { scopeId: input.scopeId } : {}),
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.groupWid ? { groupWid: input.groupWid } : {}),
    payload: input.payload
  }, {
    ...(delay !== undefined ? { delay } : {}),
    priority: (input.executionClass ?? (delay && delay > 0 ? 'maintenance' : 'interactive')) === 'interactive'
      ? JOB_PRIORITIES.interactive
      : JOB_PRIORITIES.maintenance,
    ...(input.dedupeKey ? { jobId: input.dedupeKey } : {})
  });
}

function normalizeJobOptions(options: JobsOptions): JobsOptions {
  if (options.jobId === undefined) {
    return options;
  }
  return {
    ...options,
    jobId: normalizeBullMqJobId(String(options.jobId))
  };
}
