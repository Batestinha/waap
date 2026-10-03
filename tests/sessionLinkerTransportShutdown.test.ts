import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopSessionLinkerTransport } from '../src/runtime/sessionLinker/transportShutdown';

describe('session linker transport shutdown', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports a completed transport stop', async () => {
    const stop = vi.fn(async () => undefined);

    await expect(stopSessionLinkerTransport(stop, 5000)).resolves.toEqual({ status: 'stopped' });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('bounds a transport stop that never completes', async () => {
    vi.useFakeTimers();
    const stop = vi.fn(() => new Promise<void>(() => undefined));

    const result = stopSessionLinkerTransport(stop, 5000);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(result).resolves.toEqual({ status: 'timed_out' });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('captures transport stop failures for best-effort linker cleanup', async () => {
    const failure = new Error('socket close failed');

    await expect(stopSessionLinkerTransport(
      async () => {
        throw failure;
      },
      5000
    )).resolves.toEqual({ status: 'failed', error: failure });
  });
});
