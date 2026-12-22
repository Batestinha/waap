import { assistanceHints } from '../governance/crews/operationalWorkRecovery';
import { statisticsOrigin } from '../statistics/context';
import { DurableJobQueue, type JobAddOptions } from './durableQueue';
import type { AppConfig } from '../config/runtimeConfig';
import type { BotJob, JobType } from './jobTypes';
import { commandConversationExecution } from '../../adminBot/router/commandConversation';

export type BotJobQueue = DurableJobQueue<BotJob, JobType>;

export type JobExecutionClass = 'interactive' | 'maintenance';
export const JOB_PRIORITIES = { interactive: 1, maintenance: 10 } as const;

const queueNamePrefix = 'bot-jobs';

export function createJobQueue(config: Pick<AppConfig, 'RUNTIME_BINDING_ID'>): BotJobQueue {
  return new DurableJobQueue<BotJob, JobType>(getBotQueueName(config), JOB_PRIORITIES.maintenance);
}

/** A bot's queue by binding id (console, crew work, transfers). */
export function botJobQueueFor(bindingId: string): BotJobQueue {
  return createJobQueue({ RUNTIME_BINDING_ID: bindingId });
}

/** Assistant continuations require the account runtime's command and tool registries. */
export function createAssistantContinuationQueue(config: Pick<AppConfig, 'RUNTIME_BINDING_ID'>): BotJobQueue {
  return new DurableJobQueue<BotJob, JobType>(`${getBotQueueName(config)}.assistant`);
}

export function getBotQueueName(config: Pick<AppConfig, 'RUNTIME_BINDING_ID'>): string {
  const instanceId = config.RUNTIME_BINDING_ID.trim().replace(/[^A-Za-z0-9_.-]+/g, '.').replace(/^\.+|\.+$/g, '');
  return `${queueNamePrefix}.${instanceId || 'default'}`;
}


type ScheduledJob = Awaited<ReturnType<BotJobQueue['add']>>;
const preparation = new WeakMap<BotJobQueue, (job: ScheduledJob) => Promise<void>>();
export function prepareScheduledWork(queue: BotJobQueue, prepare: (job: ScheduledJob) => Promise<void>) {
  preparation.set(queue, prepare);
}

export async function enqueueJob<T extends JobType>(
  queue: BotJobQueue,
  type: T,
  payload: BotJob<T>['payload'],
  options: JobAddOptions = {},
  envelope: { workKey?: string | undefined } = {}
): Promise<void> {
  const traffic = statisticsOrigin();
  const job = await queue.add(type, { type, payload, ...(traffic ? { statisticsTraffic: traffic } : {}),
    ...(envelope.workKey ? { workKey: envelope.workKey } : {}) } as BotJob<T>, {
    attempts: 3,
    removeOnComplete: 100,
    priority: type === 'contacts.refresh' || type === 'group.capabilityCheck'
      ? JOB_PRIORITIES.maintenance
      : JOB_PRIORITIES.interactive,
    ...options
  });
  if (type === 'plugin.job' && job?.delay > 0) await preparation.get(queue)?.(job);
}

export async function enqueuePluginJob(
  queue: BotJobQueue,
  input: {
    pluginId: string;
    jobName: string;
    assistance?: import('../../../packages/plugin-sdk/src/jobs').CrewJobAssistance | undefined;
    executionClass?: JobExecutionClass | undefined;
    unitId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    payload: unknown;
    runAt?: Date | undefined;
    delayMs?: number | undefined;
    dedupeKey?: string | undefined;
    replaceRetainedTerminalJob?: boolean | undefined;
  }
): Promise<void> {
  const assistance = input.assistance === undefined || commandConversationExecution.getStore()
    ? undefined : assistanceHints.parse(input.assistance);
  const delay = input.runAt
    ? Math.max(0, input.runAt.getTime() - Date.now())
    : input.delayMs;
  if (input.replaceRetainedTerminalJob && input.dedupeKey) {
    const jobId = input.dedupeKey;
    const retainedJob = await queue.getJob(jobId);
    if (retainedJob) {
      const state = await retainedJob.getState();
      if (state === 'completed' || state === 'failed') {
        // A concurrent sweep may already have removed or replaced this job.
        // The kept job id makes the following add idempotent either way.
        await queue.remove(jobId).catch(() => 0);
      } else if (state !== 'unknown') {
        return;
      }
    }
  }
  await enqueueJob(queue, 'plugin.job', {
    // A job a classified command enqueues keeps its conversation through delays and child jobs.
    ...(commandConversationExecution.getStore() ? { commandConversation: commandConversationExecution.getStore() } : {}),
    pluginId: input.pluginId,
    jobName: input.jobName,
    ...(assistance && { assistance }),
    ...(input.unitId ? { unitId: input.unitId } : {}),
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
