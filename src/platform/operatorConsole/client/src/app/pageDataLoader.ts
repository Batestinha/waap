export interface PageDataLoader {
  refresh(): void;
  dispose(): void;
}

/** Keep one read running and coalesce refreshes without discarding a slow initial result. */
export function createPageDataLoader<T>(options: {
  load: (signal: AbortSignal) => Promise<T>;
  loading: () => void;
  loaded: (data: T) => void;
  failed: (error: unknown) => void;
  settled: () => void;
}): PageDataLoader {
  let running = false;
  let pending = false;
  let disposed = false;
  let controller: AbortController | undefined;

  const refresh = (): void => {
    if (disposed) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    pending = false;
    controller = new AbortController();
    const signal = controller.signal;
    options.loading();
    void (async () => {
      try {
        const data = await options.load(signal);
        if (!disposed) options.loaded(data);
      } catch (error) {
        if (!disposed) options.failed(error);
      } finally {
        running = false;
        if (!disposed) {
          options.settled();
          if (pending) refresh();
        }
      }
    })();
  };

  return {
    refresh,
    dispose() {
      disposed = true;
      pending = false;
      controller?.abort();
    }
  };
}
