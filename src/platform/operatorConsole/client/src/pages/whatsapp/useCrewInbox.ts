import { rowId } from '../../../../crewInboxContract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { decodeInboxCursor, inboxItemChat, INBOX_MAX_PAGE_SIZE, INBOX_PAGE_SIZE, type CrewInbox } from '../../../../crewInboxContract';
import { ApiError, api, errorMessage } from '../../api/client';
import { createPageDataLoader, type PageDataLoader } from '../../app/pageDataLoader';

type ReadInboxPage = (pageSize: number, cursor?: string) => Promise<CrewInbox>;

async function readInboxWindowOnce(size: number, read: ReadInboxPage): Promise<CrewInbox | undefined> {
  const first = await read(Math.min(size, INBOX_MAX_PAGE_SIZE));
  if (!first.nextCursor || size <= INBOX_MAX_PAGE_SIZE) return first;
  const items = [...first.items];
  const seen = new Set(items.map(item => rowId(inboxItemChat(item))));
  // Reload the loaded window from the beginning. An activity change can move
  // a chat across any cursor, and the cursor is an offset in the current order.
  let cursor: CrewInbox['nextCursor'] = first.nextCursor;
  for (let offset = INBOX_MAX_PAGE_SIZE; cursor && offset < size; offset += INBOX_MAX_PAGE_SIZE) {
    const page = await read(Math.min(size - offset, INBOX_MAX_PAGE_SIZE), cursor);
    if (page.pageRevision !== first.pageRevision) return undefined;
    for (const item of page.items) {
      const id = rowId(inboxItemChat(item));
      if (!seen.has(id)) {
        seen.add(id);
        items.push(item);
      }
    }
    cursor = page.nextCursor;
  }
  const active = items.filter(item => !inboxItemChat(item).archived);
  const archived = items.filter(item => inboxItemChat(item).archived);
  return { ...first, items: active.concat(archived), nextCursor: cursor };
}

export async function readInboxWindow(size: number, read: ReadInboxPage): Promise<CrewInbox> {
  // An archive change or a reorder between requests can shift an offset past a row. Retry the whole window once.
  const window = await readInboxWindowOnce(size, read) ?? await readInboxWindowOnce(size, read);
  if (!window) throw new Error('The chat list changed while loading. Try again.');
  return window;
}

export function useCrewInbox(listKey: string, refreshKey: number, onAuthLost: () => void) {
  const [state, setState] = useState<{ key: string; data: CrewInbox | null; loading: boolean; error: string }>({
    key: '', data: null, loading: false, error: ''
  });
  const active = useRef<{ loader: PageDataLoader; size: number } | null>(null);
  const authLost = useRef(onAuthLost);
  authLost.current = onAuthLost;

  useEffect(() => {
    const input = JSON.parse(listKey) as Record<string, unknown> | null;
    setState({ key: listKey, data: null, loading: Boolean(input), error: '' });
    if (!input) return;
    const loader = createPageDataLoader<CrewInbox>({
      load: signal => readInboxWindow(active.current?.size ?? INBOX_PAGE_SIZE, async (pageSize, cursor) => {
        const { result } = await api<{ result: CrewInbox }>('/api/v1/operator-console/actions/crew.inbox', {
          method: 'POST', signal, bodyJson: { ...input, pageSize, ...(cursor ? { cursor } : {}) }
        });
        return result;
      }),
      loading: () => setState(current => ({ ...current, loading: true, error: '' })),
      loaded: data => setState(current => ({ ...current, data })),
      failed: error => {
        if (error instanceof ApiError && error.status === 401) {
          loader.dispose();
          authLost.current();
        }
        setState(current => ({
          ...current, loading: false, error: errorMessage(error),
          data: error instanceof ApiError && [401, 403].includes(error.status) ? null : current.data
        }));
      },
      settled: () => setState(current => ({ ...current, loading: false }))
    });
    active.current = { loader, size: INBOX_PAGE_SIZE };
    return () => {
      active.current = null;
      loader.dispose();
    };
  }, [listKey]);

  const reload = useCallback(() => active.current?.loader.refresh(), []);
  useEffect(() => { reload(); }, [listKey, refreshKey, reload]);

  const cursor = state.key === listKey ? state.data?.nextCursor : null;
  const moreBusy = Boolean(state.loading && cursor && active.current && active.current.size > decodeInboxCursor(cursor));

  function more() {
    if (!cursor || moreBusy || !active.current) return;
    active.current.size = decodeInboxCursor(cursor) + INBOX_PAGE_SIZE;
    reload();
  }

  return state.key === listKey ? { ...state, reload, more, moreBusy } :
    { data: null, loading: listKey !== 'null', error: '', reload, more, moreBusy };
}
