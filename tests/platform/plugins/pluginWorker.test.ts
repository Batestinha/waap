import { describe, expect, it } from 'vitest';
import { deferred } from '../../../src/platform/pluginRuntime/worker/channel';
import { Dispatch } from '../../../src/platform/pluginRuntime/worker/dispatch';

describe('plugin generation handover', () => {
  it('lets admitted handlers finish and releases queued calls in order on the new worker', async () => {
    const router = new Dispatch<number>();
    const gate = deferred();
    router.open(1);
    const first = router.run(async version => { await gate.promise; return version; });
    const drained = router.drain(500);
    const calls: string[] = [];
    const queued = ['a', 'b', 'c'].map(name => router.run(async version => { calls.push(name + version); }));
    gate.resolve();
    await drained;
    expect(await first).toBe(1);
    expect(calls).toEqual([]);
    router.open(2);
    await Promise.all(queued);
    expect(calls).toEqual(['a2', 'b2', 'c2']);
  });

  it('allows rollback on drain timeout without replaying in-flight work', async () => {
    const router = new Dispatch<number>();
    const gate = deferred();
    router.open(1);
    const original = router.run(async () => gate.promise);
    const drain = router.drain(10);
    const queued = router.run(async version => version);
    await expect(drain).rejects.toThrow('timed out');
    router.open(1);
    expect(await queued).toEqual(1);
    gate.resolve();
    await original;
    await router.drain(10);
    const held = router.run(async version => version);
    router.stop();
    await expect(held).rejects.toThrow('unavailable');
    expect(() => router.open(2)).toThrow('stopped');
  });
});
