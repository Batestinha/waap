import Redis from 'ioredis';
import {
  GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS,
  type GroupControlCooldownState,
  type GroupControlCooldownStore,
  type GroupControlCooldownStoreRuntime,
  type RecordGroupControlRateLimitInput,
  validateGroupControlCooldownState,
  validateRecordInput
} from './groupControlCooldownStore';

type RedisCooldownClient = Pick<Redis, 'eval' | 'get'>;

/** Redis persistence for the account-scoped provider cooldown and strike count. */
export class RedisGroupControlCooldownStore implements GroupControlCooldownStore {
  constructor(private readonly redis: RedisCooldownClient) {}

  async read(accountId: string): Promise<GroupControlCooldownState | undefined> {
    const raw = await this.redis.get(cooldownKey(accountId));
    if (raw === null) {
      return undefined;
    }
    return validateGroupControlCooldownState(JSON.parse(raw) as unknown);
  }

  async recordRateLimit(
    accountId: string,
    input: RecordGroupControlRateLimitInput
  ): Promise<GroupControlCooldownState> {
    validateRecordInput(input);
    const result = await this.redis.eval(
      RECORD_RATE_LIMIT_SCRIPT,
      1,
      cooldownKey(accountId),
      String(input.nowMs),
      String(input.baseCooldownMs),
      String(input.maxCooldownMs),
      String(input.jitterMs),
      String(input.jitterUnit),
      String(input.strikeResetAfterMs),
      String(input.providerRetryAfterMs ?? 0)
    );
    if (typeof result !== 'string') {
      throw new Error(`Invalid Redis group-control cooldown result: ${String(result)}`);
    }
    return validateGroupControlCooldownState(JSON.parse(result) as unknown);
  }
}

/**
 * Creates an owned, lazy Redis connection. Runtime integration must close this
 * handle after draining its governor; injected Redis clients remain caller-owned.
 */
export function createRedisGroupControlCooldownStore(
  redisUrl: string
): GroupControlCooldownStoreRuntime {
  const redis = new Redis(redisUrl, {
    autoResendUnfulfilledCommands: false,
    commandTimeout: GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS,
    connectTimeout: GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS,
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    socketTimeout: GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS
  });
  let lastErrorAtMs: number | undefined;
  redis.on('error', () => {
    lastErrorAtMs = Date.now();
  });
  const store = new RedisGroupControlCooldownStore(redis);
  return {
    store,
    status: () => ({
      backend: 'redis',
      connectionState: redis.status,
      ...(lastErrorAtMs !== undefined ? { lastErrorAtMs } : {})
    }),
    close: async () => {
      if (redis.status === 'end') {
        return;
      }
      if (redis.status === 'wait') {
        redis.disconnect();
        return;
      }
      try {
        await redis.quit();
      } catch {
        redis.disconnect();
      }
    }
  };
}

const RECORD_RATE_LIMIT_SCRIPT = `
local now_ms = tonumber(ARGV[1])
local base_ms = tonumber(ARGV[2])
local max_ms = tonumber(ARGV[3])
local jitter_ms = tonumber(ARGV[4])
local jitter_unit = tonumber(ARGV[5])
local reset_after_ms = tonumber(ARGV[6])
local provider_retry_after_ms = tonumber(ARGV[7])

local previous_raw = redis.call('GET', KEYS[1])
local previous = nil
if previous_raw then
  previous = cjson.decode(previous_raw)
end

local strike_count = 1
local previous_until_ms = 0
if previous then
  previous_until_ms = tonumber(previous.untilMs)
  if now_ms - tonumber(previous.lastRateLimitAtMs) <= reset_after_ms then
    strike_count = tonumber(previous.strikeCount) + 1
  end
end

local exponent = math.min(strike_count - 1, 30)
local exponential_ms = math.min(max_ms, base_ms * (2 ^ exponent))
local jittered_ms = math.min(max_ms, exponential_ms + math.floor(jitter_ms * jitter_unit))
local cooldown_ms = math.max(provider_retry_after_ms, jittered_ms)
local until_ms = math.max(previous_until_ms, now_ms + cooldown_ms)
local state = {
  untilMs = until_ms,
  strikeCount = strike_count,
  lastRateLimitAtMs = now_ms
}
local serialized = cjson.encode(state)
local ttl_ms = math.max(reset_after_ms, until_ms - now_ms)
redis.call('SET', KEYS[1], serialized, 'PX', math.max(1, ttl_ms))
return serialized
`;

function cooldownKey(accountId: string): string {
  const normalized = accountId.trim();
  if (!normalized) {
    throw new Error('Group-control cooldown account ID is required.');
  }
  return `transport:group-control-cooldown:${normalized}`;
}
