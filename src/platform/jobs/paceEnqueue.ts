import { createHash } from 'node:crypto';
import { Queue } from 'bullmq';
import type { AppConfig } from '../config/runtimeConfig';
import type { BotJob, BotJobPayloads, JobType } from './jobTypes';
import { createRedisConnection, enqueueJob, getBotQueueName, JOB_PRIORITIES, type BotJobQueue } from './queue';

/**
 * Crew work on a member's own job queue (12-09 agreement with the crew session): the crew commits its work claim, then
 * puts the work on the chosen member's queue, where it runs at that account's pace. Idempotent on the work key, so a
 * sweep may enqueue a committed claim again without doubling the work.
 */
export interface PaceEnqueueInput<T extends JobType = JobType> {
  /** The member that does the work. */
  bindingId: string;
  /** The crew's key for the work; kept raw in the job (`workKey`), hashed into its id. */
  workKey: string;
  type: T;
  payload: BotJobPayloads[T];
  /** Not before then (for example the member's paceOutlook startAt). */
  runAt?: Date | undefined;
}

export interface PaceEnqueueResult {
  jobId: string;
  /** False when the queue already holds a job for this work key (waiting, delayed, running, or kept after it ended). */
  created: boolean;
  /** The existing job's state, when not created. */
  state?: string | undefined;
}

export type PaceEnqueue = <T extends JobType>(input: PaceEnqueueInput<T>) => Promise<PaceEnqueueResult>;

/** BullMQ refuses ':' in custom job ids, and crew work keys hold them (`unit:plugin:key`). */
export function paceJobId(workKey: string): string {
  return `crew-${createHash('sha256').update(workKey).digest('hex').slice(0, 40)}`;
}

export function createPaceEnqueue(config: Pick<AppConfig, 'REDIS_URL'>, options: {
  queueFor?: ((bindingId: string) => BotJobQueue) | undefined;
  now?: (() => number) | undefined;
} = {}): { paceEnqueue: PaceEnqueue; close(): Promise<void> } {
  const queues = new Map<string, BotJobQueue>();
  const now = options.now ?? Date.now;
  const queueFor = options.queueFor ?? ((bindingId: string) => {
    let queue = queues.get(bindingId);
    if (!queue) {
      queue = new Queue<BotJob>(getBotQueueName({ RUNTIME_BINDING_ID: bindingId }), { connection: createRedisConnection(config) }) as BotJobQueue;
      queues.set(bindingId, queue);
    }
    return queue;
  });
  const paceEnqueue: PaceEnqueue = async (input) => {
    if (!input.workKey) throw new Error('paceEnqueue needs a work key.');
    const queue = queueFor(input.bindingId);
    const jobId = paceJobId(input.workKey);
    const existing = await queue.getJob(jobId);
    if (existing) return { jobId, created: false, state: await existing.getState() };
    const delay = input.runAt ? Math.max(0, input.runAt.getTime() - now()) : 0;
    await enqueueJob(queue, input.type, input.payload, {
      jobId,
      ...(delay > 0 ? { delay } : {}),
      priority: JOB_PRIORITIES.maintenance
    }, { workKey: input.workKey });
    return { jobId, created: true };
  };
  return {
    paceEnqueue,
    close: async () => { await Promise.all([...queues.values()].map((queue) => queue.close())); queues.clear(); }
  };
}
