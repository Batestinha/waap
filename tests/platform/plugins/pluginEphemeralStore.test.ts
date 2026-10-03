import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryPluginEphemeralStore } from '../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';

describe('MemoryPluginEphemeralStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores, increments, and deletes values', async () => {
    const store = new MemoryPluginEphemeralStore('test.plugin');

    await store.set('key', { value: 1 });
    await expect(store.get('key')).resolves.toEqual({ value: 1 });
    await expect(store.increment('count')).resolves.toBe(1);
    await expect(store.increment('count')).resolves.toBe(2);
    await expect(store.delete('key')).resolves.toBe(1);
    await expect(store.get('key')).resolves.toBeUndefined();
  });

  it('namespaces values by plugin id', async () => {
    const left = new MemoryPluginEphemeralStore('left.plugin');
    const right = new MemoryPluginEphemeralStore('right.plugin');

    await left.set('shared', 'left');
    await right.set('shared', 'right');

    await expect(left.get('shared')).resolves.toBe('left');
    await expect(right.get('shared')).resolves.toBe('right');
  });

  it('atomically sets expiring values only when absent', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-26T12:00:00.000Z'));
    const store = new MemoryPluginEphemeralStore('test.plugin');

    await expect(store.setIfAbsent('lease', 'first', 1_000)).resolves.toBe(true);
    await expect(store.setIfAbsent('lease', 'second', 1_000)).resolves.toBe(false);
    await expect(store.get('lease')).resolves.toBe('first');

    vi.setSystemTime(new Date('2026-07-26T12:00:01.001Z'));
    await expect(store.setIfAbsent('lease', 'third', 1_000)).resolves.toBe(true);
    await expect(store.get('lease')).resolves.toBe('third');
  });

  it('atomically admits an idempotent request across every rate-limit dimension', async () => {
    const store = new MemoryPluginEphemeralStore('test.plugin');
    const request = {
      idempotencyKey: 'admission:request-1',
      idempotencyTtlMilliseconds: 60_000,
      windowSeconds: 60,
      dimensions: [
        { key: 'rate:wid:abc', limit: 1 },
        { key: 'rate:account:xyz', limit: 1 }
      ]
    };

    await expect(Promise.all(Array.from(
      { length: 20 },
      () => store.admitRateLimit(request)
    ))).resolves.toEqual(Array.from({ length: 20 }, () => 'allowed'));
    await expect(store.get('rate:wid:abc')).resolves.toBe(1);
    await expect(store.get('rate:account:xyz')).resolves.toBe(1);

    const rejected = { ...request, idempotencyKey: 'admission:request-2' };
    await expect(store.admitRateLimit(rejected)).resolves.toBe('rejected');
    await expect(store.admitRateLimit(rejected)).resolves.toBe('rejected');
    await expect(store.get('rate:wid:abc')).resolves.toBe(2);
    await expect(store.get('rate:account:xyz')).resolves.toBe(2);
  });
});
