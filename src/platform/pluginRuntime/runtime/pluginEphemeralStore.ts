import Redis from 'ioredis';

export interface PluginEphemeralStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlSeconds?: number | undefined): Promise<void>;
  setIfAbsent(key: string, value: unknown, ttlMilliseconds: number): Promise<boolean>;
  delete(key: string): Promise<number>;
  increment(key: string, ttlSeconds?: number | undefined): Promise<number>;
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

  private key(key: string): string {
    return `plugin:${this.pluginId}:${key}`;
  }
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
