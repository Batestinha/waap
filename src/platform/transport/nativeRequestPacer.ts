import Redis from 'ioredis';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const operationClock = new AsyncLocalStorage<{ acquire: () => Promise<void>; active: boolean }>();

export function acquireCurrentNativeOperationSlot(): Promise<void> | undefined {
  const clock = operationClock.getStore();
  return clock?.active ? clock.acquire() : undefined;
}

export async function runWithNativeOperationClock<T>(
  acquire: () => Promise<void>,
  task: () => Promise<T>
): Promise<T> {
  const scope = { acquire, active: true };
  try {
    return await operationClock.run(scope, task);
  } finally {
    scope.active = false;
  }
}

export const NATIVE_REQUEST_INTERVAL_MS = 3_000;

// Redis owns both the clock and the grant. A delayed or restarted worker must
// compete for a new grant rather than spending a slot it reserved in advance.
const TAKE = `
local ttl = redis.call('PTTL', KEYS[1])
if ttl == -1 then return redis.error_reply('Native request clock has no expiry') end
if ttl > 0 then return ttl end
redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
return 0
`;

export class NativeRequestPacer {
  constructor(
    private readonly redis: Pick<Redis, 'eval'>,
    private readonly wait: (ms: number) => Promise<void> = sleep
  ) {}

  async acquire(): Promise<void> {
    for (;;) {
      const remaining = await this.redis.eval(
        TAKE,
        1,
        'wabp:native-request-clock:v1',
        NATIVE_REQUEST_INTERVAL_MS
      );
      if (remaining === 0) return;
      if (typeof remaining !== 'number' || remaining < 1)
        throw new Error('Invalid native request clock response.');
      await this.wait(remaining);
    }
  }
}

export function createNativeRequestPacer(redisUrl: string) {
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false,
    commandTimeout: 4500,
    connectTimeout: 4000
  });
  // Callers receive command errors. A disconnected clock cannot authorize a dispatch.
  redis.on('error', () => {});
  const pacer = new NativeRequestPacer(redis);
  return { acquire: () => pacer.acquire(), close: () => redis.disconnect() };
}
