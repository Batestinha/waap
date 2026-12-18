import { useEffect, useRef, useState } from 'react';
import { useFeedback } from '#ui';
import { api } from '../api/client';

const WORKSPACE_ORDER_PATH = '/api/v1/operator-console/workspace-order';

export function readWorkspaceOrder(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); }
  catch { return null; }
}

function cacheWorkspaceOrder(key: string, order: readonly string[]): void {
  try { localStorage.setItem(key, JSON.stringify(order)); } catch { /* The server has it; only the first paint differs. */ }
}

/** The ids of an order kept only in this browser, or null when it was never customized here. */
export function customizedOrder(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  return ids.length ? ids : null;
}

/**
 * The operator's workspace order. The server owns it; this browser keeps a copy so that the menu paints in the right order
 * at once. An order that only this browser knows (from before the server kept it) is handed to the server.
 */
export function useWorkspaceOrder(storageKey: string, signedIn: boolean): { saved: unknown; reorder: (order: string[]) => void } {
  const { toast } = useFeedback();
  const [state, setState] = useState(() => ({ key: storageKey, order: readWorkspaceOrder(storageKey) }));
  const changed = useRef(false);
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const put = (order: readonly string[]) => {
    // One at a time, so that the last drag is also the last write.
    const write = writes.current.then(() => api(WORKSPACE_ORDER_PATH, { method: 'PUT', bodyJson: { order } }));
    writes.current = write.catch(() => undefined);
    return write;
  };
  useEffect(() => {
    const cached = readWorkspaceOrder(storageKey);
    setState({ key: storageKey, order: cached });
    changed.current = false;
    if (!signedIn) return;
    const controller = new AbortController();
    void api<{ order: string[] | null }>(WORKSPACE_ORDER_PATH, { signal: controller.signal }).then(({ order }) => {
      if (controller.signal.aborted || changed.current) return;
      if (order) {
        setState({ key: storageKey, order });
        cacheWorkspaceOrder(storageKey, order);
        return;
      }
      const own = customizedOrder(cached);
      if (own) return put(own);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [storageKey, signedIn]);
  return {
    saved: state.key === storageKey ? state.order : readWorkspaceOrder(storageKey),
    reorder: order => {
      changed.current = true;
      setState({ key: storageKey, order });
      cacheWorkspaceOrder(storageKey, order);
      put(order).catch(() => { void toast.warning('This order is kept in this browser only. Saving it to your account failed.'); });
    }
  };
}
