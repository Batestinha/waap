import { describe, expect, it, vi } from 'vitest';
import { createLatestAsyncQueue } from '../src/platform/operatorConsole/client/src/app/latestAsyncQueue';

describe('operator console latest async queue', () => {
  it('keeps only the newest pending autosave while a save is running', async () => {
    const firstSave = deferred<void>();
    const queue = createLatestAsyncQueue<number, string>();
    const seen: number[] = [];
    const run = vi.fn(async (value: number) => {
      seen.push(value);
      if (value === 1) {
        await firstSave.promise;
      }
      return `saved:${value}`;
    });

    const first = queue.enqueue(1, run);
    const second = queue.enqueue(2, run);
    const third = queue.enqueue(3, run);

    expect(run).toHaveBeenCalledTimes(1);
    expect(queue.isRunning()).toBe(true);

    firstSave.resolve(undefined);

    await expect(first).resolves.toBe('saved:1');
    await expect(second).resolves.toBe('saved:3');
    await expect(third).resolves.toBe('saved:3');
    expect(seen).toEqual([1, 3]);
    expect(queue.isRunning()).toBe(false);
  });

  it('rejects every caller whose latest pending save fails', async () => {
    const firstSave = deferred<void>();
    const queue = createLatestAsyncQueue<number, string>();
    const error = new Error('save failed');
    const run = vi.fn(async (value: number) => {
      if (value === 1) {
        await firstSave.promise;
        return 'saved:1';
      }
      throw error;
    });

    const first = queue.enqueue(1, run);
    const second = queue.enqueue(2, run);
    const third = queue.enqueue(3, run);

    firstSave.resolve(undefined);

    await expect(first).resolves.toBe('saved:1');
    await expect(second).rejects.toBe(error);
    await expect(third).rejects.toBe(error);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void; reject: (reason?: unknown) => void } {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}
