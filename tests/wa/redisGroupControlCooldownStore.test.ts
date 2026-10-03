import { describe, expect, it, vi } from 'vitest';
import { RedisGroupControlCooldownStore } from '../../src/platform/transport/redisGroupControlCooldownStore';

describe('RedisGroupControlCooldownStore', () => {
  it('reads validated account cooldown state from its dedicated key', async () => {
    const get = vi.fn().mockResolvedValue(JSON.stringify({
      untilMs: 12_000,
      strikeCount: 2,
      lastRateLimitAtMs: 10_000
    }));
    const store = new RedisGroupControlCooldownStore({ get, eval: vi.fn() } as never);

    await expect(store.read(' account-1 ')).resolves.toEqual({
      untilMs: 12_000,
      strikeCount: 2,
      lastRateLimitAtMs: 10_000
    });
    expect(get).toHaveBeenCalledWith('transport:group-control-cooldown:account-1');
  });

  it('rejects malformed persisted state instead of silently dropping a cooldown', async () => {
    const store = new RedisGroupControlCooldownStore({
      get: vi.fn().mockResolvedValue(JSON.stringify({ untilMs: 'later' })),
      eval: vi.fn()
    } as never);

    await expect(store.read('account-1')).rejects.toThrow(
      'Invalid persisted group-control cooldown deadline.'
    );
  });

  it('records one rate-limit strike through the atomic Redis script', async () => {
    const evalScript = vi.fn().mockResolvedValue(JSON.stringify({
      untilMs: 61_500,
      strikeCount: 1,
      lastRateLimitAtMs: 1_000
    }));
    const store = new RedisGroupControlCooldownStore({
      get: vi.fn(),
      eval: evalScript
    } as never);

    await expect(store.recordRateLimit('account-1', {
      nowMs: 1_000,
      baseCooldownMs: 60_000,
      maxCooldownMs: 900_000,
      jitterMs: 5_000,
      jitterUnit: 0.1,
      strikeResetAfterMs: 1_800_000,
      providerRetryAfterMs: 10_000
    })).resolves.toEqual({
      untilMs: 61_500,
      strikeCount: 1,
      lastRateLimitAtMs: 1_000
    });
    expect(evalScript).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('GET', KEYS[1])"),
      1,
      'transport:group-control-cooldown:account-1',
      '1000',
      '60000',
      '900000',
      '5000',
      '0.1',
      '1800000',
      '10000'
    );
  });
});
