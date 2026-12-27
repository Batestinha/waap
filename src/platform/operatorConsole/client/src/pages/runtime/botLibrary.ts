import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { BotDirectory } from '../../../../botDirectory';
import type { joinPreview } from '../../../../../governance/crews/unitJoin';

export type Directory = Awaited<ReturnType<BotDirectory['read']>>;
export type Account = Directory['accounts'][number];
export type JoinPreview = Awaited<ReturnType<typeof joinPreview>>;
export const surfaceNames = { bot: 'Bot-wide tasks', self: 'Message yourself' };
export const directoryPath = '/api/v1/bots';
export const option = (item: { id: string; name: string }) => ({ label: item.name, value: item.id });
const directoryChanged = 'waap:directory-changed';
export async function postBot<T>(bodyJson: Record<string, unknown>) {
  const result = await api<T>(directoryPath, { method: 'POST', bodyJson });
  if (bodyJson.action !== 'joinPreview') window.dispatchEvent(new Event(directoryChanged));
  return result;
}

export function useBotLibrary(refresh: number) {
  const [data, setData] = useState<Directory>();
  const [error, fail] = useState('');
  const [tick, reload] = useState(0);
  useEffect(() => {
    const refresh = () => reload(n => n + 1);
    window.addEventListener(directoryChanged, refresh);
    return () => window.removeEventListener(directoryChanged, refresh);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void api<Directory>(directoryPath, { signal: controller.signal }).then(value => { setData(value); fail(''); })
      .catch(e => { if (!controller.signal.aborted) fail(errorMessage(e)); });
    return () => controller.abort();
  }, [tick, refresh]);
  // Repaint a visible countdown without polling WhatsApp or discarding a draft.
  const [, tickClock] = useState(0);
  const timed = data?.accounts.some(a => a.restrictions.some(n => n.active && n.endsAt && +new Date(n.endsAt) > Date.now()));
  useEffect(() => {
    if (!timed) return;
    const timer = window.setInterval(() => tickClock(n => n + 1), 30000);
    return () => window.clearInterval(timer);
  }, [timed]);
  return { data, error, reload: () => reload(n => n + 1) };
}
