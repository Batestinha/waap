import { useEffect, useRef, useState } from 'react';
import { api, withQueryParams } from '../../api/client';
import type { ChatEvent } from '../../../../../chatEvents/chatEventContract';
import type { InboxChat } from '../../../../crewInboxContract';
import { chatEventMatches } from './useChatEvents';

interface Presence {
  kind: 'typing' | 'recording' | 'online' | 'offline';
  name?: string;
  lastSeen?: string;
  expiresAt: number;
}

export function chatAddresses(chat: Pick<InboxChat, 'id' | 'aliases'>) {
  return [chat.id, ...(chat.aliases ?? [])].flatMap(id => [
    id, id.replace(/@c\.us$/u, '@s.whatsapp.net'), id.replace(/@s\.whatsapp\.net$/u, '@c.us')
  ]);
}

export function presenceText(events: Presence[], group: boolean, pt: boolean, activityOnly = false) {
  const active = events.filter(event => event.expiresAt > Date.now());
  const writing = active.find(event => event.kind === 'typing' || event.kind === 'recording');
  if (writing) {
    const text = writing.kind === 'typing' ? (pt ? 'a escrever…' : 'typing…') : (pt ? 'a gravar áudio…' : 'recording audio…');
    if (group && writing.name) return writing.name + ' ' + text;
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  if (group || activityOnly) return undefined;
  if (active.some(event => event.kind === 'online')) return 'Online';
  const lastSeen = active.find(event => event.lastSeen)?.lastSeen;
  if (!lastSeen) return undefined;
  return (pt ? 'Visto pela última vez ' : 'Last seen ') + new Intl.DateTimeFormat(pt ? 'pt-PT' : 'en-GB',
    { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(lastSeen));
}

export function useChatPresence(crewId: string, selected: InboxChat | null, viewer: string, open: boolean) {
  const [values, setValues] = useState<Record<string, Presence[]>>({});
  const requests = useRef(new Map<string, AbortController>());
  const scope = useRef(crewId);
  scope.current = crewId;
  const keyOf = (binding: string, id: string) => JSON.stringify([crewId, binding, id]);

  async function read(runtimeBindingId: string, chatId: string) {
    if (!crewId || !runtimeBindingId) return;
    const key = keyOf(runtimeBindingId, chatId);
    requests.current.get(key)?.abort();
    const controller = new AbortController();
    requests.current.set(key, controller);
    try {
      const result = await api<Presence[] | null>(withQueryParams('/api/v1/whatsapp/presence', { crewId, runtimeBindingId, chatId }),
        { signal: controller.signal });
      if (!controller.signal.aborted && scope.current === crewId) {
        setValues(current => {
          const next = Object.fromEntries(Object.entries(current).filter(([, events]) => events.some(event => event.expiresAt > Date.now())));
          if (Array.isArray(result) && result.length) next[key] = result;
          else delete next[key];
          return next;
        });
      }
    } catch { /* Presence is optional. */ }
    finally { if (requests.current.get(key) === controller) requests.current.delete(key); }
  }

  const chatId = selected?.id;
  const personal = selected?.kind === 'personal';
  useEffect(() => {
    const pending = requests.current;
    return () => { for (const controller of pending.values()) controller.abort(); pending.clear(); };
  }, [crewId]);
  useEffect(() => {
    if (!crewId || !open || !chatId || !viewer) return;
    const controller = new AbortController();
    const openChat = () => {
      if (document.hidden) return;
      if (personal) void api('/api/v1/whatsapp/presence', {
        method: 'POST', bodyJson: { crewId, runtimeBindingId: viewer, chatId }, signal: controller.signal
      }).catch(() => undefined);
      void read(viewer, chatId);
    };
    document.addEventListener('visibilitychange', openChat);
    openChat();
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', openChat);
    };
  }, [crewId, chatId, viewer, open, personal]);

  useEffect(() => {
    const times = Object.values(values).flat().map(event => event.expiresAt).filter(time => time > Date.now());
    if (!times.length) return;
    const timer = setTimeout(() => setValues(current => Object.fromEntries(Object.entries(current)
      .filter(([, events]) => events.some(event => event.expiresAt > Date.now())))), Math.min(...times) - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [values]);

  const pt = navigator.language.startsWith('pt');
  return {
    subtitle: chatId ? presenceText(values[keyOf(viewer, chatId)] ?? [], !personal, pt) : undefined,
    typing(chat: InboxChat) {
      const binding = chat.id === chatId ? viewer : chat.actionBindingId;
      return binding ? presenceText(values[keyOf(binding, chat.id)] ?? [], chat.kind !== 'personal', pt, true) : undefined;
    },
    async handle(hint: ChatEvent, chats: InboxChat[]) {
      const candidates = [...(selected ? [selected] : []), ...chats.filter(chat => chat.id !== chatId)]
        .filter(chat => (chat.id === chatId ? viewer : chat.actionBindingId) === hint.bindingId);
      for (const chat of candidates) {
        if (await chatEventMatches(hint.chatId, chatAddresses(chat))) {
          if (scope.current === crewId) await read(hint.bindingId, chat.id);
          break;
        }
      }
    }
  };
}
