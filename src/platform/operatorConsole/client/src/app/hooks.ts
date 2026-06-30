import { useCallback, useEffect, useRef, useState } from 'react';
import type { AsyncState } from '../components/AsyncState';
import { ApiError, api, errorMessage } from '../api/client';

export function usePageData<T>(path: string, refreshKey: number, onAuthLost: () => void): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);

  const reload = useCallback(() => setLocalRefresh((value) => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    void api<T>(path)
      .then((payload) => {
        if (!cancelled) {
          setData(payload);
        }
      })
      .catch((nextError) => {
        if (nextError instanceof ApiError && nextError.status === 401) {
          onAuthLost();
          return;
        }
        if (!cancelled) {
          setError(errorMessage(nextError));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [path, refreshKey, localRefresh, onAuthLost]);

  return { data, loading, error, reload };
}

export function useOptionalPageData<T>(path: string | null, refreshKey: number, onAuthLost: () => void): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);
  const lastPathRef = useRef<string | null>(null);

  const reload = useCallback(() => setLocalRefresh((value) => value + 1), []);

  useEffect(() => {
    if (!path) {
      lastPathRef.current = null;
      setData(null);
      setLoading(false);
      setError('');
      return;
    }

    let cancelled = false;
    const pathChanged = lastPathRef.current !== path;
    lastPathRef.current = path;
    setLoading(true);
    setError('');
    if (pathChanged) {
      setData(null);
    }
    void api<T>(path)
      .then((payload) => {
        if (!cancelled) {
          setData(payload);
        }
      })
      .catch((nextError) => {
        if (nextError instanceof ApiError && nextError.status === 401) {
          onAuthLost();
          return;
        }
        if (!cancelled) {
          setError(errorMessage(nextError));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [path, refreshKey, localRefresh, onAuthLost]);

  if (!path) {
    return { data: null, loading: false, error: '', reload: () => undefined };
  }
  const pathChanged = lastPathRef.current !== path;
  return {
    data: pathChanged ? null : data,
    loading: loading || pathChanged,
    error: pathChanged ? '' : error,
    reload
  };
}
