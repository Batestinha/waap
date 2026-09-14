import { useCallback, useEffect, useRef, useState } from 'react';
import type { AsyncState } from '../components/AsyncState';
import { ApiError, api, errorMessage } from '../api/client';
import { createPageDataLoader, type PageDataLoader } from './pageDataLoader';

export function usePageData<T>(path: string, refreshKey: number, onAuthLost: () => void): AsyncState<T> {
  return useOptionalPageData<T>(path, refreshKey, onAuthLost);
}

export function useOptionalPageData<T>(path: string | null, refreshKey: number, onAuthLost: () => void): AsyncState<T> {
  const [state, setState] = useState<{ path: string | null; data: T | null; loading: boolean; error: string }>({
    path: null, data: null, loading: false, error: ''
  });
  const [localRefresh, setLocalRefresh] = useState(0);
  const active = useRef<{ path: string; loader: PageDataLoader } | null>(null);
  const authLost = useRef(onAuthLost);
  authLost.current = onAuthLost;
  const reload = useCallback(() => setLocalRefresh((value) => value + 1), []);

  useEffect(() => {
    if (active.current?.path !== path) {
      active.current?.loader.dispose();
      active.current = null;
      setState({ path, data: null, loading: Boolean(path), error: '' });
    }
    if (!path) return;
    if (!active.current) {
      active.current = {
        path,
        loader: createPageDataLoader<T>({
          load: (signal) => api<T>(path, { signal }),
          loading: () => setState((current) => ({ ...current, loading: true, error: '' })),
          loaded: (data) => setState((current) => ({ ...current, data })),
          failed: (error) => {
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
  }, [path, refreshKey, localRefresh]);

  useEffect(() => () => {
    active.current?.loader.dispose();
    active.current = null;
  }, []);

  // Never display a previous scope's data, including the render before effects run.
  if (!path || state.path !== path) {
    return { data: null, loading: Boolean(path), error: '', reload };
  }
  return { data: state.data, loading: state.loading, error: state.error, reload };
}
