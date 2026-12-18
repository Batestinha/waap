/**
 * Shares one computation per key: concurrent callers wait for the same promise and a failure is never kept. A
 * success is reused for `ttlMs`; after that the last good value is still served at once while a single refresh runs
 * in the background (stale-while-revalidate), so a slow computation is paid on a request only for a new key. Keys
 * should carry everything the result depends on (for example the installed plugin rows), so a change computes
 * afresh at once. Disable stale-while-revalidate when a caller must await the next fresh result.
 */
export function createKeyedResultCache<T>(options: { ttlMs: number; staleWhileRevalidate?: boolean; maxEntries?: number; now?: () => number }) {
  const now = options.now ?? Date.now;
  const entries = new Map<string, { at: number; value: Promise<T>; good?: T; hasGood: boolean; refreshing?: Promise<T> | undefined }>();
  const start = (key: string, compute: () => Promise<T>) => {
    const value = compute();
    const previous = options.staleWhileRevalidate === false ? undefined : entries.get(key);
    const entry = { at: now(), value, hasGood: previous?.hasGood ?? false, ...(previous?.hasGood ? { good: previous.good as T } : {}) };
    entries.set(key, entry);
    value.then(result => {
      const current = entries.get(key);
      if (current?.value === value) Object.assign(current, {
        ...(options.staleWhileRevalidate === false ? { at: now() } : {}),
        good: result, hasGood: true, refreshing: undefined
      });
    }, () => {
      const current = entries.get(key);
      if (current?.value !== value) return;
      // A failed refresh keeps serving the last good value; a failed first computation is forgotten.
      if (current.hasGood) Object.assign(current, { value: Promise.resolve(current.good as T), refreshing: undefined });
      else entries.delete(key);
    });
    while (entries.size > (options.maxEntries ?? 16)) entries.delete(entries.keys().next().value as string);
    return value;
  };
  return {
    get(key: string, compute: () => Promise<T>): Promise<T> {
      const cached = entries.get(key);
      if (!cached) return start(key, compute);
      if (now() - cached.at < options.ttlMs || cached.refreshing) return cached.hasGood && cached.refreshing ? Promise.resolve(cached.good as T) : cached.value;
      if (!cached.hasGood) return cached.value;
      if (options.staleWhileRevalidate === false) return start(key, compute);
      const good = cached.good as T;
      const refreshing = start(key, compute);
      const entry = entries.get(key);
      if (entry) entry.refreshing = refreshing;
      return Promise.resolve(good);
    },
    clear(): void { entries.clear(); }
  };
}
