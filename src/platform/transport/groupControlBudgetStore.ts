import { randomBytes } from 'node:crypto';
import Redis from 'ioredis';

/**
 * Human pace for group changes and server lookups (Core API 0.3.61, user 12-03: "wabp should never ever permit
 * calling native whatsapp apis at super human speeds"): how many an account made in the last hour and day.
 *
 * The count lives in Redis, shared by every process of the account, so a restart doesn't hand out a fresh
 * budget (the 12-03 rate limit came right after restarts). Checking and recording are one atomic step.
 */
export type GroupControlBudgetKind = 'mutation' | 'read';

export interface GroupControlBudgetLimits {
  perHour: number;
  /** 0 or absent: no daily budget. */
  perDay?: number | undefined;
}

export type GroupControlBudgetTake = { ok: true } | { ok: false; retryAtMs: number };

export interface GroupControlBudgetStore {
  /** Records one operation at `nowMs` if the budgets allow it; otherwise changes nothing and says when they will. */
  take(accountId: string, kind: GroupControlBudgetKind, nowMs: number, limits: GroupControlBudgetLimits): Promise<GroupControlBudgetTake>;
  close(): Promise<void>;
}

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** The decision on a sorted list of past operation times (oldest first), shared by both stores. */
export function budgetRetryAt(times: readonly number[], nowMs: number, limits: GroupControlBudgetLimits): number | undefined {
  let retryAtMs = 0;
  const thisHour = times.filter((time) => time > nowMs - HOUR);
  if (limits.perHour > 0 && thisHour.length >= limits.perHour) retryAtMs = Math.max(retryAtMs, thisHour[thisHour.length - limits.perHour]! + HOUR);
  const today = times.filter((time) => time > nowMs - DAY);
  if (limits.perDay && limits.perDay > 0 && today.length >= limits.perDay) retryAtMs = Math.max(retryAtMs, today[today.length - limits.perDay]! + DAY);
  return retryAtMs > 0 ? retryAtMs : undefined;
}

export class MemoryGroupControlBudgetStore implements GroupControlBudgetStore {
  private readonly times = new Map<string, number[]>();

  async take(accountId: string, kind: GroupControlBudgetKind, nowMs: number, limits: GroupControlBudgetLimits): Promise<GroupControlBudgetTake> {
    const key = `${accountId}\u0000${kind}`;
    const kept = (this.times.get(key) ?? []).filter((time) => time > nowMs - DAY);
    const retryAtMs = budgetRetryAt(kept, nowMs, limits);
    if (retryAtMs !== undefined) {
      this.times.set(key, kept);
      return { ok: false, retryAtMs };
    }
    kept.push(nowMs);
    this.times.set(key, kept);
    return { ok: true };
  }

  async close(): Promise<void> {}
}

// One sorted set per account and kind; scores are operation times. Returns 0 when recorded, else the retry time.
const TAKE_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local hourLimit = tonumber(ARGV[3])
local dayLimit = tonumber(ARGV[4])
local HOUR = 3600000
local DAY = 86400000
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - DAY)
local retry = 0
if hourLimit > 0 then
  local n = redis.call('ZCOUNT', key, '(' .. string.format('%d', now - HOUR), '+inf')
  if n >= hourLimit then
    local oldest = redis.call('ZRANGEBYSCORE', key, '(' .. string.format('%d', now - HOUR), '+inf', 'WITHSCORES', 'LIMIT', n - hourLimit, 1)
    retry = math.max(retry, tonumber(oldest[2]) + HOUR)
  end
end
if dayLimit > 0 then
  local n = redis.call('ZCARD', key)
  if n >= dayLimit then
    local oldest = redis.call('ZRANGE', key, n - dayLimit, n - dayLimit, 'WITHSCORES')
    retry = math.max(retry, tonumber(oldest[2]) + DAY)
  end
end
if retry > 0 then return string.format('%d', retry) end
redis.call('ZADD', key, now, ARGV[2])
redis.call('PEXPIRE', key, DAY + HOUR)
return '0'
`;

type RedisBudgetClient = Pick<Redis, 'eval'>;

export class RedisGroupControlBudgetStore implements GroupControlBudgetStore {
  constructor(private readonly redis: RedisBudgetClient) {}

  async take(accountId: string, kind: GroupControlBudgetKind, nowMs: number, limits: GroupControlBudgetLimits): Promise<GroupControlBudgetTake> {
    const key = `wabp:group-control-budget:v1:${accountId}:${kind}`;
    const member = `${nowMs}:${randomBytes(6).toString('hex')}`;
    const answer = await this.redis.eval(TAKE_SCRIPT, 1, key, String(nowMs), member, String(limits.perHour), String(limits.perDay ?? 0));
    const retryAtMs = Number(answer);
    if (!Number.isFinite(retryAtMs)) throw new Error('Group-control budget answer was not a number.');
    return retryAtMs > 0 ? { ok: false, retryAtMs } : { ok: true };
  }

  async close(): Promise<void> {}
}

/**
 * Redis first; while Redis can't be reached the count is kept in this process, so the pace still holds (only a
 * restart in that time starts it again).
 */
export function createRedisGroupControlBudgetStore(redisUrl: string, logger?: { warn(object: unknown, message: string): void }): GroupControlBudgetStore {
  const redis = new Redis(redisUrl, {
    autoResendUnfulfilledCommands: false,
    commandTimeout: 2_000,
    connectTimeout: 2_000,
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    socketTimeout: 2_000
  });
  redis.on('error', () => undefined);
  return withMemoryFallback(new RedisGroupControlBudgetStore(redis), logger, async () => {
    if (redis.status === 'end') return;
    if (redis.status === 'wait') { redis.disconnect(); return; }
    try { await redis.quit(); } catch { redis.disconnect(); }
  });
}

export function withMemoryFallback(
  primary: GroupControlBudgetStore,
  logger?: { warn(object: unknown, message: string): void },
  closePrimary: () => Promise<void> = () => primary.close()
): GroupControlBudgetStore {
  const fallback = new MemoryGroupControlBudgetStore();
  let warned = false;
  return {
    async take(accountId, kind, nowMs, limits) {
      try {
        return await primary.take(accountId, kind, nowMs, limits);
      } catch (error) {
        if (!warned) logger?.warn({ error }, 'Group-control budget state unavailable; counting in this process');
        warned = true;
        return fallback.take(accountId, kind, nowMs, limits);
      }
    },
    close: closePrimary
  };
}
