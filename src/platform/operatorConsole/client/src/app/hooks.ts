import { cacheableRead, isDirectoryRead, loadPageRead, previousRead, readGeneration } from './pageReadCache';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AsyncState } from '../components/AsyncState';
import { ApiError, api, errorMessage } from '../api/client';
import { createPageDataLoader, type PageDataLoader } from './pageDataLoader';

export function usePageData<T>(path: string, refreshKey: number, onAuthLost: () => void): AsyncState<T> {
  return useOptionalPageData<T>(path, refreshKey, onAuthLost);
}

export function useOptionalPageData<T>(path: string | null, refreshKey: number, onAuthLost: () => void, readBody?: string): AsyncState<T> {
  if (readBody !== undefined && (!path || !isDirectoryRead(path))) throw new Error('Unsupported directory read.');
  const key = path && (readBody === undefined ? path : path + ' ' + readBody);
  const cached = path && key && cacheableRead(path) ? previousRead<T>(key) : null;
  const [state, setState] = useState<{ path: string | null; data: T | null; loading: boolean; error: string }>({
    path: null, data: null, loading: false, error: ''
  });
  const [localRefresh, setLocalRefresh] = useState(0);
  const active = useRef<{ path: string; loader: PageDataLoader } | null>(null);
  const authLost = useRef(onAuthLost);
  authLost.current = onAuthLost;
  const reload = useCallback(() => setLocalRefresh((value) => value + 1), []);

  useEffect(() => {
    if (active.current?.path !== key) {
      active.current?.loader.dispose();
      active.current = null;
      setState({ path: key, data: cached || null, loading: Boolean(path), error: '' });
    }
    if (!path || !key) return;
    if (!active.current) {
      active.current = {
        path: key,
        loader: createPageDataLoader<T>({
          load: (signal) => {
            const read = (requestSignal?: AbortSignal) => api<T>(path, {
              ...(requestSignal ? { signal: requestSignal } : {}), ...(readBody === undefined ? {} : { method: 'POST', bodyJson: JSON.parse(readBody) })
            });
            if (!cacheableRead(path)) return read(signal);
            const epoch = readGeneration();
            return loadPageRead(key, () => read()).then(data => {
              if (epoch !== readGeneration()) throw new DOMException('Superseded read', 'AbortError');
              return data;
            });
          },
          loading: () => setState((current) => ({ ...current, loading: true, error: '' })),
          loaded: (data) => setState((current) => ({ ...current, data })),
          failed: (error) => {
            if (error instanceof DOMException && error.name === 'AbortError') { active.current?.loader.refresh(); return; }
            if (error instanceof ApiError && [401,403].includes(error.status)) setState(current => ({ ...current, data: null }));
            if (error instanceof ApiError && error.status === 401) {
              active.current?.loader.dispose();
              authLost.current();
            } else {
              setState((current) => ({ ...current, error: errorMessage(error) }));
            }
          },
          settled: () => setState((current) => ({ ...current, loading: false }))
        })
      };
    }
    active.current.loader.refresh();
  }, [key, refreshKey, localRefresh]);

  useEffect(() => () => {
    active.current?.loader.dispose();
    active.current = null;
  }, []);

  // Never display a previous scope's data, including the render before effects run.
  if (!path || state.path !== key) {
    return { data: cached || null, loading: Boolean(path), error: '', reload };
  }
  return { data: state.data, loading: state.loading, error: state.error, reload };
}

export function useDirectoryRead<T>(action: string, input: Record<string, unknown> | null, refreshKey: number, onAuthLost: () => void) {
  const state = useOptionalPageData<{ result: T }>(input ? '/api/v1/operator-console/actions/' + action : null,
    refreshKey, onAuthLost, input ? JSON.stringify(input) : undefined);
  return { ...state, data: state.data?.result ?? null };
}
