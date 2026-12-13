import Redis from 'ioredis';
import { logger } from '../logging/logger';
import type { DurableJobQueue } from './durableQueue';

/**
 * 12-13 cutover: the jobs a runtime's BullMQ queues still held (waiting, prioritized, paused, delayed) move to its
 * DBOS queues under the same ids, then leave Redis. Safe to run again: a moved job is found by its id, and a job is
 * removed from Redis only after it was added. BullMQ's repeatable jobs are dropped (periodic work uses a timer now).
 */
export async function drainBullQueues(redisUrl: string, queues: readonly DurableJobQueue[], now = Date.now()): Promise<{ moved: number; dropped: number }> {
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: true });
  let moved = 0;
  let dropped = 0;
  try {
    await redis.connect();
    for (const queue of queues) {
      const key = (part: string) => `bull:${queue.name}:${part}`;
      if (!await redis.exists(key('meta'))) continue;
      const [wait, paused, prioritized, delayed] = await Promise.all([
        redis.lrange(key('wait'), 0, -1), redis.lrange(key('paused'), 0, -1),
        redis.zrange(key('prioritized'), 0, -1), redis.zrange(key('delayed'), 0, -1, 'WITHSCORES')
      ]);
      const dueAt = new Map<string, number>();
      for (let index = 0; index < delayed.length; index += 2) dueAt.set(delayed[index]!, Math.floor(Number(delayed[index + 1]) / 0x1000));
      for (const id of [...new Set([...wait, ...paused, ...prioritized, ...dueAt.keys()])]) {
        const forget = async () => {
          await redis.multi().lrem(key('wait'), 0, id).lrem(key('paused'), 0, id).zrem(key('prioritized'), id)
            .zrem(key('delayed'), id).del(key(id), `${key(id)}:logs`).exec();
        };
        if (id.startsWith('repeat:')) { await forget(); dropped += 1; continue; }
        const hash = await redis.hgetall(key(id));
        if (!hash.name || !hash.data) { await forget(); dropped += 1; continue; }
        const opts = JSON.parse(hash.opts || '{}') as { priority?: number; attempts?: number; removeOnComplete?: boolean | number };
        const timestamp = Number(hash.timestamp) || now;
        const due = dueAt.get(id) ?? timestamp + (Number(hash.delay) || 0);
        const jobId = /^\d+$/u.test(id) ? `bull-${id}` : decodeURIComponent(id);
        await queue.add(hash.name, JSON.parse(hash.data), {
          jobId,
          delay: Math.max(0, due - now),
          ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
          attempts: opts.attempts ?? 3,
          // Moved jobs keep their id until they ran, so a second drain does not add them twice.
          removeOnComplete: /^\d+$/u.test(id) ? 100 : opts.removeOnComplete
        });
        await forget();
        moved += 1;
      }
      await redis.del(key('repeat'));
    }
  } finally {
    redis.disconnect();
  }
  if (moved || dropped) logger.info({ moved, dropped, queues: queues.map((queue) => queue.name) }, 'BullMQ jobs moved to the durable queues');
  return { moved, dropped };
}
