import { describe, expect, it, vi } from 'vitest';
import { createPageDataLoader } from '../src/platform/operatorConsole/client/src/app/pageDataLoader';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const first = deferred<string>();
  const second = deferred<string>();
  const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const loaded = vi.fn();
  const failed = vi.fn();
  const loader = createPageDataLoader<string>({
    load, loaded, failed, loading: vi.fn(), settled: vi.fn()
  });
  return { first, second, load, loaded, failed, loader };
}

describe('operator console page reads', () => {
  it('renders a response slower than polling and coalesces pending refreshes', async () => {
    const { first, second, load, loaded, loader } = fixture();
    loader.refresh();
    for (let tick = 0; tick < 10; tick += 1) loader.refresh();
    expect(load).toHaveBeenCalledTimes(1);
    first.resolve('initial page');
    await first.promise;
    expect(loaded).toHaveBeenCalledWith('initial page');
    expect(load).toHaveBeenCalledTimes(2);
    second.resolve('refreshed page');
    await second.promise;
    expect(loaded.mock.calls).toEqual([['initial page'], ['refreshed page']]);
    expect(load).toHaveBeenCalledTimes(2);
    loader.dispose();
  });

  it('aborts an obsolete page and ignores a late response even if fetch ignores cancellation', async () => {
    const { first, load, loaded, failed, loader } = fixture();
    loader.refresh();
    loader.refresh();
    const signal = load.mock.calls[0]![0] as AbortSignal;
    loader.dispose();
    expect(signal.aborted).toBe(true);
    first.resolve('previous scope');
    await first.promise;
    loader.refresh();
    expect(loaded).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('continues after a failed read and handles a queued retry without overlap', async () => {
    const { first, second, load, loaded, failed, loader } = fixture();
    loader.refresh();
    loader.refresh();
    const error = new Error('temporary outage');
    first.reject(error);
    await first.promise.catch(() => undefined);
    expect(failed).toHaveBeenCalledWith(error);
    expect(load).toHaveBeenCalledTimes(2);
    second.resolve('recovered');
    await second.promise;
    expect(loaded).toHaveBeenCalledWith('recovered');
    loader.dispose();
  });

  it('does not report an aborted old request as an authentication failure', async () => {
    const { first, failed, loader } = fixture();
    loader.refresh();
    loader.dispose();
    first.reject(new Error('unauthorized old page'));
    await first.promise.catch(() => undefined);
    expect(failed).not.toHaveBeenCalled();
  });
});
