import { describe, expect, it, vi } from 'vitest';
import { createKeyedResultCache } from '../src/platform/operatorConsole/keyedResultCache';

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('keyed result cache', () => {
  it('shares concurrent work and reuses a success within the TTL; a new key computes at once', async () => {
    const cache = createKeyedResultCache<number>({ ttlMs: 1000, now: () => 0 });
    const compute = vi.fn(async () => 7);
    expect(await Promise.all([cache.get('a', compute), cache.get('a', compute)])).toEqual([7, 7]);
    await cache.get('a', compute);
    expect(compute).toHaveBeenCalledTimes(1);
    await cache.get('b', compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('after the TTL serves the last good value at once and refreshes once in the background', async () => {
    let clock = 0; let n = 0;
    const cache = createKeyedResultCache<number>({ ttlMs: 1000, now: () => clock });
    let release!: () => void;
    const compute = vi.fn(() => { n += 1; return n === 1 ? Promise.resolve(1) : new Promise<number>(resolve => { release = () => resolve(n); }); });
    expect(await cache.get('a', compute)).toBe(1);
    clock = 1500;
    expect(await cache.get('a', compute)).toBe(1);
    expect(await cache.get('a', compute)).toBe(1);
    expect(compute).toHaveBeenCalledTimes(2);
    release(); await settle();
    expect(await cache.get('a', compute)).toBe(2);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('never keeps a failed first computation, keeps the last good value after a failed refresh, and bounds entries', async () => {
    let clock = 0;
    const cache = createKeyedResultCache<number>({ ttlMs: 1000, maxEntries: 2, now: () => clock });
    await expect(cache.get('a', async () => { throw new Error('busy'); })).rejects.toThrow('busy');
    await settle();
    expect(await cache.get('a', async () => 3)).toBe(3);
    clock = 2000;
    expect(await cache.get('a', async () => { throw new Error('down'); })).toBe(3);
    await settle();
    expect(await cache.get('a', async () => 9)).toBe(3);
    const ok = vi.fn(async () => 1);
    await cache.get('b', ok); await cache.get('c', ok); await cache.get('a', ok);
    expect(ok).toHaveBeenCalledTimes(3);
  });
});
