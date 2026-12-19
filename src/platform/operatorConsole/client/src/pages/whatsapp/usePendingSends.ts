import { useEffect, useMemo, useReducer, useRef } from 'react';
import { api, ApiError, errorMessage, withQueryParams } from '../../api/client';
import {
  previewOperatorMessage, type OperatorPendingMessage, type OperatorSendPreview,
  type OperatorSendTarget, type PendingMessagePreview
} from '../../../../operatorPendingMessage';

export type TrackSend = (
  requestId: string, content: OperatorSendPreview, retry?: () => Promise<void>, quote?: PendingMessagePreview['quote']
) => { queued: (outboxId: string) => void; failed: (error: unknown) => void };

interface PendingSend extends OperatorPendingMessage {
  local?: boolean | undefined;
  retry?: (() => Promise<void>) | undefined;
}

export function createPendingSends(changed: () => void) {
  const conversations = new Map<string, Map<string, PendingSend>>();
  const settled = new Set<string>();
  const keyOf = (target: OperatorSendTarget) => JSON.stringify([target.runtimeBindingId, target.chatId]);
  const settledKey = (target: OperatorSendTarget, requestId: string) => 'wabp.send-settled:' + keyOf(target) + ':' + requestId;
  const rows = (target: OperatorSendTarget) => {
    const key = keyOf(target);
    let list = conversations.get(key);
    if (!list) {
      list = new Map();
      conversations.set(key, list);
    }
    return list;
  };
  const hidden = (target: OperatorSendTarget, requestId: string) => {
    const key = settledKey(target, requestId);
    if (settled.has(key)) return true;
    try { return sessionStorage.getItem(key) === '1'; } catch { return false; }
  };
  const update = (target: OperatorSendTarget, requestId: string, patch: Partial<PendingSend>) => {
    const list = rows(target);
    const previous = list.get(requestId);
    if (!previous || hidden(target, requestId)) return;
    list.set(requestId, { ...previous, ...patch });
    changed();
  };
  return {
    list: (target: OperatorSendTarget) => [...rows(target).values()].sort((a, b) => a.createdAt - b.createdAt),
    begin(target: OperatorSendTarget, requestId: string, preview: PendingMessagePreview, retry?: () => Promise<void>) {
      const list = rows(target);
      if (!hidden(target, requestId)) {
        const previous = list.get(requestId);
        list.set(requestId, { ...preview, requestId, status: 'pending', createdAt: previous?.createdAt ?? Date.now(), local: true, retry });
        changed();
      }
      return {
        queued: (outboxId: string) => update(target, requestId, { outboxId }),
        failed: (error: unknown) => {
          if (rows(target).get(requestId)?.outboxId) return;
          update(target, requestId, { status: 'failed', reason: errorMessage(error) });
        }
      };
    },
    merge(target: OperatorSendTarget, persisted: OperatorPendingMessage[]) {
      const list = rows(target);
      for (const row of persisted) {
        if (hidden(target, row.requestId)) continue;
        const previous = list.get(row.requestId);
        // Keep the immediate caption and quote preview from this composer.
        list.set(row.requestId, { ...row, ...(previous?.local ? {
          kind: previous.kind, text: previous.text, quote: previous.quote, createdAt: previous.createdAt, local: true
        } : {}) });
      }
      changed();
    },
    settle(target: OperatorSendTarget, requestId: string) {
      const key = settledKey(target, requestId);
      settled.add(key);
      try { sessionStorage.setItem(key, '1'); } catch { /* Session storage may be disabled. */ }
      if (rows(target).delete(requestId)) changed();
    },
    update
  };
}

export interface PendingTranscript {
  messages: OperatorPendingMessage[];
  bot: 'restarting' | 'offline' | 'ready';
  match: (requestId: string) => void;
  dismiss: (requestId: string) => void;
  retry: (requestId: string) => void;
}

export function usePendingSends(target: OperatorSendTarget, bot: PendingTranscript['bot'], notifyArrival: () => void,
  onAuthLost: () => void) {
  const [revision, changed] = useReducer(value => value + 1, 0);
  const store = useMemo(() => createPendingSends(changed), []);
  const { runtimeBindingId, chatId } = target;
  const scoped = useMemo(() => ({ runtimeBindingId, chatId }), [runtimeBindingId, chatId]);
  const list = useMemo(() => store.list(scoped), [store, scoped, revision]);
  const polling = list.some(row => row.status === 'pending');
  const request = useRef<() => void>(() => {});
  const activeScope = useRef(scoped);
  activeScope.current = scoped;
  const callbacks = useRef({ onAuthLost, notifyArrival });
  callbacks.current = { onAuthLost, notifyArrival };
  useEffect(() => {
    if (!runtimeBindingId || !chatId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    let reread = false;
    const load = () => {
      if (signal.aborted) return;
      if (loading) { reread = true; return; }
      loading = true;
      void api<OperatorPendingMessage[]>(withQueryParams('/api/v1/whatsapp/delivery', { ...scoped, transcript: 'true' }), { signal })
        .then(rows => {
          if (signal.aborted) return;
          const before = new Map(store.list(scoped).map(row => [row.requestId, row.status]));
          store.merge(scoped, rows);
          if (rows.some(row => row.status === 'sent' && before.has(row.requestId) && before.get(row.requestId) !== 'sent')) {
            callbacks.current.notifyArrival();
          }
        })
        .catch(error => {
          if (!signal.aborted && error instanceof ApiError && error.status === 401) callbacks.current.onAuthLost();
        })
        .finally(() => {
          loading = false;
          if (!reread) return;
          reread = false;
          load();
        });
    };
    request.current = load;
    load();
    return () => { controller.abort(); request.current = () => {}; };
  }, [store, scoped, runtimeBindingId, chatId]);
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(() => { if (!document.hidden) request.current(); }, 1800);
    return () => window.clearInterval(timer);
  }, [scoped, polling]);

  const track: TrackSend = (requestId, content, retry, quote) => {
    const tracking = store.begin(scoped, requestId, previewOperatorMessage(content, quote), retry);
    return {
      queued: outboxId => {
        tracking.queued(outboxId);
        if (activeScope.current === scoped) request.current();
      },
      failed: error => {
        tracking.failed(error);
        if (activeScope.current === scoped) request.current();
      }
    };
  };
  return {
    track,
    transcript: {
      bot,
      messages: list.map(({ retry, local: _local, ...row }) => ({ ...row, canRetry: row.canRetry || Boolean(retry && !row.outboxId) })),
      match: requestId => store.settle(scoped, requestId),
      dismiss: requestId => store.settle(scoped, requestId),
      retry: requestId => {
        const row = store.list(scoped).find(item => item.requestId === requestId && item.status === 'failed');
        if (!row) return;
        if (row.retry && !row.outboxId) {
          void row.retry();
        } else if (row.canRetry && row.outboxId) {
          store.update(scoped, requestId, { status: 'pending', reason: undefined, canRetry: false });
          void api('/api/v1/whatsapp/delivery/retry', { method: 'POST', bodyJson: { ...scoped, outboxId: row.outboxId } })
            .catch(error => store.update(scoped, requestId, { status: 'failed', reason: errorMessage(error) }))
            .finally(() => request.current());
        }
      }
    } satisfies PendingTranscript
  };
}
