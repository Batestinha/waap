import { describe, expect, it, vi } from 'vitest';
import {
  createLatestAsyncQueue,
  createStructuralMutationBarrier
} from '../src/platform/operatorConsole/client/src/app/latestAsyncQueue';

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

  it('waits for both the running and latest pending save before becoming idle', async () => {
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
    let idle = false;
    const wait = queue.waitForIdle().then(() => {
      idle = true;
    });

    await Promise.resolve();
    expect(idle).toBe(false);

    firstSave.resolve(undefined);
    await Promise.all([first, second, wait]);

    expect(seen).toEqual([1, 2]);
    expect(idle).toBe(true);
  });

  it('serializes whole-calendar snapshots while coalescing newer credential edits', async () => {
    interface CalendarDraft {
      id: string;
      label: string;
      publication: {
        secretSource: 'inline' | 'piwigo-default';
        secret: string;
      };
    }

    const firstSave = deferred<void>();
    const queue = createLatestAsyncQueue<CalendarDraft[], void>();
    let calendarsRef: CalendarDraft[] = [{
      id: 'events',
      label: 'Events',
      publication: { secretSource: 'inline', secret: 'stale-inline-secret' }
    }];
    const persistedSnapshots: CalendarDraft[][] = [];
    let activeSaves = 0;

    const persist = vi.fn(async (calendars: CalendarDraft[]) => {
      activeSaves += 1;
      expect(activeSaves).toBe(1);
      if (persistedSnapshots.length === 0) {
        await firstSave.promise;
      }
      persistedSnapshots.push(calendars);
      activeSaves -= 1;
    });
    const updateAndSave = (update: (calendar: CalendarDraft) => CalendarDraft) => {
      const nextCalendars = calendarsRef.map((calendar) => calendar.id === 'events' ? update(calendar) : calendar);
      calendarsRef = nextCalendars;
      return queue.enqueue(nextCalendars, persist);
    };

    const first = updateAndSave((calendar) => ({ ...calendar, label: 'Community events' }));
    const second = updateAndSave((calendar) => ({
      ...calendar,
      publication: { ...calendar.publication, secretSource: 'piwigo-default', secret: '' }
    }));
    const third = updateAndSave((calendar) => ({ ...calendar, label: 'Community calendar' }));

    firstSave.resolve(undefined);
    await Promise.all([first, second, third]);

    expect(persist).toHaveBeenCalledTimes(2);
    expect(persistedSnapshots[1]).toEqual(calendarsRef);
    expect(persistedSnapshots[1]?.[0]).toEqual({
      id: 'events',
      label: 'Community calendar',
      publication: { secretSource: 'piwigo-default', secret: '' }
    });
  });

  it('prevents a stale autosave from restoring an old key after a structural rename', async () => {
    vi.useFakeTimers();
    try {
      const firstSave = deferred<void>();
      const queue = createLatestAsyncQueue<string, void>();
      const barrier = createStructuralMutationBarrier(queue);
      const saves: string[] = [];
      let persistedKey = 'place';
      let saveCount = 0;
      const save = vi.fn(async (key: string) => {
        saveCount += 1;
        if (saveCount === 1) {
          await firstSave.promise;
        }
        saves.push(key);
        persistedKey = key;
      });

      const runningSave = queue.enqueue('style', save);
      const pendingSave = queue.enqueue('style', save);
      const timer = setTimeout(() => {
        if (barrier.allowsRoutineWork()) {
          void queue.enqueue('style', save);
        }
      }, 700);

      const rename = barrier.run(
        () => clearTimeout(timer),
        async () => {
          expect(barrier.allowsRoutineWork()).toBe(false);
          persistedKey = 'activity';
          await vi.advanceTimersByTimeAsync(700);
        }
      );

      expect(barrier.allowsRoutineWork()).toBe(false);
      expect(persistedKey).toBe('place');

      firstSave.resolve(undefined);
      await Promise.all([runningSave, pendingSave, rename]);

      expect(saves).toEqual(['style', 'style']);
      expect(persistedKey).toBe('activity');
      expect(barrier.allowsRoutineWork()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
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
