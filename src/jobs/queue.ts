import { Queue, type ConnectionOptions, type JobsOptions } from 'bullmq';
import type { AppConfig } from '../config';
import type { BotJob, JobType } from './jobTypes';

export type BotJobQueue = Queue<BotJob, void, JobType>;

const queueNamePrefix = 'bot-jobs';

export function createRedisConnection(config: AppConfig): ConnectionOptions {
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

export function getBotQueueName(config: Pick<AppConfig, 'BOT_INSTANCE_ID'>): string {
  const instanceId = config.BOT_INSTANCE_ID.trim().replace(/[^A-Za-z0-9_.-]+/g, '.').replace(/^\.+|\.+$/g, '');
  return `${queueNamePrefix}.${instanceId || 'default'}`;
}

export async function enqueueJob<T extends JobType>(
  queue: BotJobQueue,
  type: T,
  payload: BotJob<T>['payload'],
  options: JobsOptions = {}
): Promise<void> {
  await queue.add(type, { type, payload } as BotJob<T>, {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: 100,
    removeOnFail: 500,
    ...options
  });
}
