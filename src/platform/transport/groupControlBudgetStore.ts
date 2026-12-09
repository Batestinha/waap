import Redis from 'ioredis';
import { bucketIsFull, bucketOutlook, bucketReadyAt, bucketTake, type PaceBucket, type PaceBucketPolicy } from './pace';

/**
 * Pace of group changes, group and community creation, contact saves and server lookups (user 12-09: rates, not hourly
 * or daily quotas): one token bucket per account and class (see pace.ts), plus a minimum gap per class.
 *
 * The buckets live in Redis, shared by every process of the account, so a restart doesn't hand out a fresh burst (the
 * 12-03 and 12-08 rate limits came right after restarts). Checking and taking are one atomic step.
 */
export type GroupControlPaceClass = 'lookup' | 'groupChange' | 'groupCreate' | 'contactSave'
  /** Pace gate (user 12-09, no exceptions): media downloads, read receipts, presence (typing), connecting and pairing. */
  | 'media' | 'receipt' | 'presence' | 'session';

export interface GroupControlBucketPolicy extends PaceBucketPolicy {
  /** Minimum time between two calls of this class (0: none beyond the governor's own spacing). */
  spacingMs: number;
}

export type GroupControlBudgetTake = { ok: true } | { ok: false; retryAtMs: number };

/** How a call takes its token (pace.ts tiers): `reserve` tokens must stay (background work); `force` takes one anyway (critical). */
export interface GroupControlBudgetTakeOptions {
  reserve?: number | undefined;
  force?: boolean | undefined;
}

export interface GroupControlBudgetStore {
  /** Takes one token at `nowMs` if the class's pace allows a call now; otherwise changes nothing and says when it will. */
  take(accountId: string, paceClass: GroupControlPaceClass, nowMs: number, policy: GroupControlBucketPolicy,
    options?: GroupControlBudgetTakeOptions): Promise<GroupControlBudgetTake>;
  /** When `count` calls of the class queued now would start and finish; changes nothing. */
  outlook(accountId: string, paceClass: GroupControlPaceClass, nowMs: number, policy: GroupControlBucketPolicy, count: number): Promise<{ startAt: number; doneAt: number }>;
  close(): Promise<void>;
}

interface StoredBucket extends PaceBucket {
  /** The last call's time, for the class's spacing. */
  last?: number | undefined;
}

/** The decision on one class's bucket, shared by both stores. */
export function bucketDecision(bucket: StoredBucket | undefined, nowMs: number, policy: GroupControlBucketPolicy,
  options: GroupControlBudgetTakeOptions = {}): { ok: true; next: StoredBucket } | { ok: false; retryAtMs: number } {
  const spacedAt = bucket?.last !== undefined ? bucket.last + policy.spacingMs : nowMs;
  const readyAt = Math.max(spacedAt, bucketReadyAt(bucket, nowMs, policy, options.reserve ?? 0));
  if (readyAt > nowMs && options.force !== true) return { ok: false, retryAtMs: readyAt };
  return { ok: true, next: { ...bucketTake(bucket, nowMs, policy), last: nowMs } };
}

export class MemoryGroupControlBudgetStore implements GroupControlBudgetStore {
  private readonly buckets = new Map<string, StoredBucket>();

  async take(accountId: string, paceClass: GroupControlPaceClass, nowMs: number, policy: GroupControlBucketPolicy,
    options?: GroupControlBudgetTakeOptions): Promise<GroupControlBudgetTake> {
    const key = `${accountId}\u0000${paceClass}`;
    const decision = bucketDecision(this.buckets.get(key), nowMs, policy, options);
    if (!decision.ok) return decision;
    this.buckets.set(key, decision.next);
    return { ok: true };
  }

  async outlook(accountId: string, paceClass: GroupControlPaceClass, nowMs: number, policy: GroupControlBucketPolicy, count: number) {
    const bucket = this.buckets.get(`${accountId}\u0000${paceClass}`);
    return bucketOutlook(bucket, nowMs, policy, count, policy.spacingMs, bucket?.last !== undefined ? bucket.last + policy.spacingMs : nowMs);
  }

  /** Forgets full buckets; for tests and long-lived fallbacks. */
  prune(nowMs: number, policies: (paceClass: GroupControlPaceClass) => GroupControlBucketPolicy): void {
    for (const [key, bucket] of this.buckets) {
      const paceClass = key.slice(key.indexOf('\u0000') + 1) as GroupControlPaceClass;
      const policy = policies(paceClass);
      if (bucketIsFull(bucket, nowMs, policy) && (bucket.last ?? 0) + policy.spacingMs <= nowMs) this.buckets.delete(key);
    }
  }

  async close(): Promise<void> {}
}

// One hash per account and class: tokens, at (their time), last (the last call). Returns 0 when taken, else the retry time.
// Burst 0 stops the class: the answer is then a day from now, and the caller treats it as a long wait. ARGV[6] is the
// reserve a background call must leave, ARGV[7] '1' for a critical call: it takes a token whatever the level, and the
// bucket may go below zero (the key then lives until it has refilled).
const TAKE_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local burst = tonumber(ARGV[3])
local spacing = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])
local reserve = tonumber(ARGV[6] or '0')
local force = ARGV[7] == '1'
if burst <= 0 and not force then return string.format('%d', now + 86400000) end
if reserve > burst - 1 then reserve = math.max(0, burst - 1) end
local stored = redis.call('HMGET', key, 'tokens', 'at', 'last')
local tokens = burst
if stored[1] and stored[2] then
  tokens = math.min(burst, tonumber(stored[1]) + math.max(0, now - tonumber(stored[2])) / interval)
end
local ready = now
if stored[3] then ready = math.max(ready, tonumber(stored[3]) + spacing) end
if tokens < 1 + reserve then ready = math.max(ready, now + math.ceil((1 + reserve - tokens) * interval)) end
if ready > now and not force then return string.format('%d', ready) end
redis.call('HSET', key, 'tokens', tostring(tokens - 1), 'at', string.format('%d', now), 'last', string.format('%d', now))
redis.call('PEXPIRE', key, math.max(ttl, math.ceil((burst - tokens + 1) * interval) + spacing + 60000))
return '0'
`;

type RedisBudgetClient = Pick<Redis, 'eval' | 'hmget'>;

export class RedisGroupControlBudgetStore implements GroupControlBudgetStore {
  constructor(private readonly redis: RedisBudgetClient) {}

  async take(accountId: string, paceClass: GroupControlPaceClass, nowMs: number, policy: GroupControlBucketPolicy,
    options: GroupControlBudgetTakeOptions = {}): Promise<GroupControlBudgetTake> {
    const answer = await this.redis.eval(TAKE_SCRIPT, 1, bucketKey(accountId, paceClass), String(nowMs), String(policy.intervalMs),
      String(policy.burst), String(policy.spacingMs), String(bucketTtlMs(policy)), String(Math.max(0, Math.floor(options.reserve ?? 0))),
      options.force === true ? '1' : '0');
    const retryAtMs = Number(answer);
    if (!Number.isFinite(retryAtMs)) throw new Error('Group-control pace answer was not a number.');
    return retryAtMs > 0 ? { ok: false, retryAtMs } : { ok: true };
  }

  async outlook(accountId: string, paceClass: GroupControlPaceClass, nowMs: number, policy: GroupControlBucketPolicy, count: number) {
    const [tokens, at, last] = await this.redis.hmget(bucketKey(accountId, paceClass), 'tokens', 'at', 'last');
    const bucket: StoredBucket | undefined = tokens !== null && at !== null
      ? { tokens: Number(tokens), at: Number(at), ...(last !== null ? { last: Number(last) } : {}) } : undefined;
    return bucketOutlook(bucket, nowMs, policy, count, policy.spacingMs, last !== null ? Number(last) + policy.spacingMs : nowMs);
  }

  async close(): Promise<void> {}
}

function bucketKey(accountId: string, paceClass: GroupControlPaceClass): string {
  return `wabp:pace-bucket:v1:${accountId}:${paceClass}`;
}

/** Long enough for the bucket to refill and the spacing to pass: after that an absent bucket means the same. */
function bucketTtlMs(policy: GroupControlBucketPolicy): number {
  return Math.max(60_000, Math.ceil(policy.intervalMs * Math.max(1, policy.burst)) + policy.spacingMs + 60_000);
}

/**
 * Redis first; while Redis can't be reached the pace is kept in this process, so it still holds (only a restart in
 * that time starts it again).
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
  const warnOnce = (error: unknown) => {
    if (!warned) logger?.warn({ error }, 'Group-control pace state unavailable; pacing in this process');
    warned = true;
  };
  return {
    async take(accountId, paceClass, nowMs, policy, options) {
      try {
        return await primary.take(accountId, paceClass, nowMs, policy, options);
      } catch (error) {
        warnOnce(error);
        return fallback.take(accountId, paceClass, nowMs, policy, options);
      }
    },
    async outlook(accountId, paceClass, nowMs, policy, count) {
      try {
        return await primary.outlook(accountId, paceClass, nowMs, policy, count);
      } catch (error) {
        warnOnce(error);
        return fallback.outlook(accountId, paceClass, nowMs, policy, count);
      }
    },
    close: closePrimary
  };
}
