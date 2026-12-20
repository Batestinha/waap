import { createContext, useContext, useEffect, useState } from 'react';
import { api } from '../../api/client';
import { archiveCopy, whatsAppPlainText } from '../whatsapp/conversationDirectory';
import type { InboxMessagePreview } from '../../../../crewInboxContract';

export interface ChatNotificationPreferences {
  enabled: boolean;
  sound: boolean;
  hidePreview: boolean;
}
const defaultPreferences = { enabled: false, sound: false, hidePreview: false };
export const ChatNotificationOwner = createContext('');
const CHANGED = 'wabp-chat-notification-preferences';

const preferencePath = '/api/v1/operator-console/chat-notification-preferences';

export function useChatNotificationPreferences() {
  const owner = useContext(ChatNotificationOwner);
  const key = owner && 'wabp.chat-notification-revision.' + owner;
  const [preferences, setPreferences] = useState(defaultPreferences);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!key) return;
    let active: AbortController | undefined;
    function read() {
      active?.abort();
      const request = new AbortController();
      active = request;
      void api<ChatNotificationPreferences>(preferencePath, { signal: request.signal }).then(value => {
        if (!request.signal.aborted) { setPreferences(value); setLoaded(true); }
      }).catch(() => undefined);
    }
    const change = (event: StorageEvent) => { if (!event.key || event.key === key) read(); };
    const updated = (event: Event) => {
      active?.abort();
      setPreferences((event as CustomEvent<ChatNotificationPreferences>).detail);
    };
    read();
    window.addEventListener('storage', change);
    window.addEventListener(CHANGED, updated);
    return () => {
      active?.abort();
      window.removeEventListener('storage', change);
      window.removeEventListener(CHANGED, updated);
    };
  }, [key]);
  return {
    owner, preferences, loaded,
    async save(fields: Partial<ChatNotificationPreferences>) {
      const saved = await api<ChatNotificationPreferences>(preferencePath, { method: 'PATCH', bodyJson: fields });
      window.dispatchEvent(new CustomEvent(CHANGED, { detail: saved }));
      try { localStorage.setItem(key, crypto.randomUUID()); } catch { /* The other tabs refresh on reload. */ }
    }
  };
}

export interface ChatNotice {
  chatId: string;
  aliases: string[];
  runtimeBindingId: string;
  messageId: string;
  title: string;
  preview: InboxMessagePreview;
}

export function previewText(preview: InboxMessagePreview, language: 'en' | 'pt') {
  const copy = archiveCopy[language];
  const types: Record<string, string> = copy.previewTypes;
  const text = preview.text ? whatsAppPlainText(preview.text) : types[preview.type] ?? copy.previewTypes.message;
  return preview.authorName ? preview.authorName + ': ' + text : text;
}

interface Receipt {
  key: string;
  chatId: string;
  aliases: string[];
  unread: boolean;
}

export function noticeSuppressed(chat: string[], viewed: string[]) {
  const normalize = (address: string) => address.replace(/@s\.whatsapp\.net$/u, '@c.us');
  const current = new Set(viewed.map(normalize));
  return chat.some(address => current.has(normalize(address)));
}

/** Web Locks serializes the ledger updates across all tabs of this origin. */
export function createChatNoticeLedger(storage: Pick<Storage, 'getItem' | 'setItem'>, key: string,
  exclusive: <T>(run: () => T) => Promise<T>) {
  const read = (): Receipt[] => {
    try { return JSON.parse(storage.getItem(key) ?? '[]'); } catch { return []; }
  };
  return {
    count: () => read().filter(row => row.unread).length,
    accept(notice: ChatNotice, viewed: string[]) {
      return exclusive(() => {
        const unread = !noticeSuppressed([notice.chatId, ...notice.aliases], viewed);
        // The same stanza can be archived through several bots in a crew.
        const identity = notice.chatId.endsWith('@g.us')
          ? JSON.stringify([notice.chatId, notice.messageId])
          : JSON.stringify([notice.runtimeBindingId, notice.messageId]);
        const rows = read();
        if (rows.some(row => row.key === identity)) return false;
        rows.push({ key: identity, chatId: notice.chatId, aliases: notice.aliases, unread });
        storage.setItem(key, JSON.stringify(rows.slice(-1000)));
        return unread;
      });
    },
    view(addresses: string[]) {
      return exclusive(() => {
        const rows = read();
        let changed = false;
        for (const row of rows) {
          if (!row.unread || !noticeSuppressed([row.chatId, ...row.aliases], addresses)) continue;
          row.unread = false;
          changed = true;
        }
        if (changed) storage.setItem(key, JSON.stringify(rows));
      });
    }
  };
}
