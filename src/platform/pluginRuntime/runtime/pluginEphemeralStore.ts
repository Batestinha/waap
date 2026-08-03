import Redis from 'ioredis';

export interface PluginRateLimitDimension {
  key: string;
  limit: number;
}

export interface PluginRateLimitAdmissionInput {
  idempotencyKey: string;
  idempotencyTtlMilliseconds: number;
  windowSeconds: number;
  dimensions: PluginRateLimitDimension[];
}

export type PluginRateLimitAdmissionResult = 'allowed' | 'rejected';

export interface PluginEphemeralStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlSeconds?: number | undefined): Promise<void>;
  setIfAbsent(key: string, value: unknown, ttlMilliseconds: number): Promise<boolean>;
  delete(key: string): Promise<number>;
  increment(key: string, ttlSeconds?: number | undefined): Promise<number>;
  admitRateLimit(input: PluginRateLimitAdmissionInput): Promise<PluginRateLimitAdmissionResult>;
}

export class MemoryPluginEphemeralStore implements PluginEphemeralStore {
  private readonly values = new Map<string, { value: unknown; expiresAt?: number | undefined }>();

  constructor(private readonly pluginId = 'global') {}

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const namespaced = this.key(key);
    const value = this.values.get(namespaced);
    if (!value) {
      return undefined;
    }
    if (value.expiresAt !== undefined && value.expiresAt <= Date.now()) {
      this.values.delete(namespaced);
      return undefined;
    }
    return value.value as T;
  }

  async set(key: string, value: unknown, ttlSeconds?: number | undefined): Promise<void> {
    this.values.set(this.key(key), {
      value,
      ...(ttlSeconds !== undefined ? { expiresAt: Date.now() + ttlSeconds * 1000 } : {})
    });
  }

  async setIfAbsent(key: string, value: unknown, ttlMilliseconds: number): Promise<boolean> {
    const namespaced = this.key(key);
    const current = this.values.get(namespaced);
    if (current && (current.expiresAt === undefined || current.expiresAt > Date.now())) {
      return false;
    }
    this.values.set(namespaced, {
      value,
      expiresAt: Date.now() + Math.max(1, ttlMilliseconds)
    });
    return true;
  }

  async delete(key: string): Promise<number> {
    return this.values.delete(this.key(key)) ? 1 : 0;
  }

  async increment(key: string, ttlSeconds?: number | undefined): Promise<number> {
    const current = await this.get<number>(key);
    const next = typeof current === 'number' ? current + 1 : 1;
    await this.set(key, next, ttlSeconds);
    return next;
  }

  async admitRateLimit(input: PluginRateLimitAdmissionInput): Promise<PluginRateLimitAdmissionResult> {
    validateRateLimitAdmission(input);
    const now = Date.now();
    const admissionKey = this.key(input.idempotencyKey);
    const admission = currentMemoryValue(this.values, admissionKey, now);
    if (admission) {
      if (admission.value === 'allowed' || admission.value === 'rejected') return admission.value;
      throw new Error(`Invalid plugin rate-limit admission value for ${input.idempotencyKey}.`);
    }

    const dimensions = input.dimensions.map((dimension) => {
      const key = this.key(dimension.key);
      const current = currentMemoryValue(this.values, key, now);
      if (current && (typeof current.value !== 'number' || !Number.isSafeInteger(current.value))) {
        throw new Error(`Invalid plugin rate-limit counter value for ${dimension.key}.`);
      }
      return { ...dimension, key, current };
    });
    const result: PluginRateLimitAdmissionResult = dimensions.some(
      (dimension) => (dimension.current?.value as number | undefined ?? 0) + 1 > dimension.limit
    ) ? 'rejected' : 'allowed';

    for (const dimension of dimensions) {
      const currentCount = dimension.current?.value as number | undefined ?? 0;
      this.values.set(dimension.key, {
        value: currentCount + 1,
        expiresAt: dimension.current?.expiresAt ?? now + input.windowSeconds * 1_000
      });
    }
    this.values.set(admissionKey, {
      value: result,
      expiresAt: now + input.idempotencyTtlMilliseconds
    });
    return result;
  }

  private key(key: string): string {
    return `${this.pluginId}:${key}`;
  }
}

export class RedisPluginEphemeralStore implements PluginEphemeralStore {
  constructor(
    private readonly pluginId: string,
    private readonly redis: Redis
  ) {}

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const raw = await this.redis.get(this.key(key));
    if (raw === null) {
      return undefined;
    }
    return JSON.parse(raw) as T;
  }

  async set(key: string, value: unknown, ttlSeconds?: number | undefined): Promise<void> {
    const serialized = JSON.stringify(value);
    if (ttlSeconds !== undefined) {
      await this.redis.set(this.key(key), serialized, 'EX', ttlSeconds);
      return;
    }
    await this.redis.set(this.key(key), serialized);
  }

  async setIfAbsent(key: string, value: unknown, ttlMilliseconds: number): Promise<boolean> {
    const result = await this.redis.set(
      this.key(key),
      JSON.stringify(value),
      'PX',
      Math.max(1, ttlMilliseconds),
      'NX'
    );
    return result === 'OK';
  }

  async delete(key: string): Promise<number> {
    return this.redis.del(this.key(key));
  }

  async increment(key: string, ttlSeconds?: number | undefined): Promise<number> {
    const namespaced = this.key(key);
    const next = await this.redis.incr(namespaced);
    if (ttlSeconds !== undefined && next === 1) {
      await this.redis.expire(namespaced, ttlSeconds);
    }
    return next;
  }

  async admitRateLimit(input: PluginRateLimitAdmissionInput): Promise<PluginRateLimitAdmissionResult> {
    validateRateLimitAdmission(input);
    const keys = [
      this.key(input.idempotencyKey),
      ...input.dimensions.map((dimension) => this.key(dimension.key))
    ];
    const result = await this.redis.eval(
      ATOMIC_RATE_LIMIT_ADMISSION_SCRIPT,
      keys.length,
      ...keys,
      String(input.idempotencyTtlMilliseconds),
      String(input.windowSeconds * 1_000),
      ...input.dimensions.map((dimension) => String(dimension.limit))
    );
    if (result === 'allowed' || result === 'rejected') return result;
    throw new Error(`Invalid Redis plugin rate-limit admission result: ${String(result)}`);
  }

  private key(key: string): string {
    return `plugin:${this.pluginId}:${key}`;
  }
}

const ATOMIC_RATE_LIMIT_ADMISSION_SCRIPT = `
local existing = redis.call('GET', KEYS[1])
if existing then
  local decoded = cjson.decode(existing)
  if decoded == 'allowed' or decoded == 'rejected' then
    return decoded
  end
  return redis.error_reply('invalid plugin rate-limit admission value')
end

local rejected = false
for index = 2, #KEYS do
  local current = tonumber(redis.call('GET', KEYS[index]) or '0')
  local limit = tonumber(ARGV[index + 1])
  if current + 1 > limit then
    rejected = true
  end
end

for index = 2, #KEYS do
  local next = redis.call('INCR', KEYS[index])
  if next == 1 then
    redis.call('PEXPIRE', KEYS[index], ARGV[2])
  end
end

local result = rejected and 'rejected' or 'allowed'
redis.call('SET', KEYS[1], cjson.encode(result), 'PX', ARGV[1])
return result
`;

function validateRateLimitAdmission(input: PluginRateLimitAdmissionInput): void {
  if (!input.idempotencyKey.trim()) throw new Error('Plugin rate-limit idempotencyKey is required.');
  if (!Number.isSafeInteger(input.idempotencyTtlMilliseconds) || input.idempotencyTtlMilliseconds <= 0) {
    throw new Error('Plugin rate-limit idempotency TTL must be a positive integer.');
  }
  if (!Number.isSafeInteger(input.windowSeconds) || input.windowSeconds <= 0) {
    throw new Error('Plugin rate-limit window must be a positive integer.');
  }
  if (input.idempotencyTtlMilliseconds < input.windowSeconds * 1_000) {
    throw new Error('Plugin rate-limit idempotency TTL must cover the full rate-limit window.');
  }
  if (input.dimensions.length === 0) throw new Error('Plugin rate-limit admission requires a dimension.');
  const keys = new Set<string>();
  for (const dimension of input.dimensions) {
    if (!dimension.key.trim()) throw new Error('Plugin rate-limit dimension key is required.');
    if (dimension.key === input.idempotencyKey || keys.has(dimension.key)) {
      throw new Error('Plugin rate-limit keys must be unique.');
    }
    if (!Number.isSafeInteger(dimension.limit) || dimension.limit <= 0) {
      throw new Error('Plugin rate-limit dimension limit must be a positive integer.');
    }
    keys.add(dimension.key);
  }
}

function currentMemoryValue(
  values: Map<string, { value: unknown; expiresAt?: number | undefined }>,
  key: string,
  now: number
): { value: unknown; expiresAt?: number | undefined } | undefined {
  const current = values.get(key);
  if (current?.expiresAt !== undefined && current.expiresAt <= now) {
    values.delete(key);
    return undefined;
  }
  return current;
}

export interface PluginEphemeralStoreFactory {
  create(pluginId: string): PluginEphemeralStore;
  close(): Promise<void>;
}

export function createRedisPluginEphemeralStoreFactory(redisUrl: string): PluginEphemeralStoreFactory {
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1
  });
  redis.on('error', () => undefined);
  return {
    create: (pluginId: string) => new RedisPluginEphemeralStore(pluginId, redis),
    close: async () => {
      if (redis.status === 'end') {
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
