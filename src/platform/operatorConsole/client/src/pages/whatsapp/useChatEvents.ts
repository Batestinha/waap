import { useEffect, useRef } from 'react';
import { chatResync, CHAT_EVENT_MAX_BYTES, parseChatEvent, publicChatEventId, type ChatEventHint } from '../../../../../chatEvents/chatEventContract';

const MIN_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 30_000;

export function connectChatEvents(crewId: string | undefined, handler: (hint: ChatEventHint) => void, receiveInBackground = false): () => void {
  if ((!crewId && !receiveInBackground) || typeof EventSource === 'undefined') return () => undefined;
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = MIN_RECONNECT_MS;

  function stop() {
    clearTimeout(retry);
    retry = undefined;
    source?.close();
    source = undefined;
  }

  function start() {
    if (source || (document.hidden && !receiveInBackground)) return;
    const connection = new EventSource('/api/v1/whatsapp/chat-events?' + new URLSearchParams(crewId ? { crewId } : { notifications: 'true' }));
    source = connection;
    connection.onmessage = event => {
      if (source !== connection || (document.hidden && !receiveInBackground) || typeof event.data !== 'string' || event.data.length > CHAT_EVENT_MAX_BYTES) return;
      const hint = event.data === JSON.stringify(chatResync) ? chatResync : parseChatEvent(event.data);
      if (!hint) return;
      delay = MIN_RECONNECT_MS;
      handler(hint);
    };
    connection.onerror = () => {
      if (source !== connection) return;
      stop();
      if (document.hidden && !receiveInBackground) return;
      retry = setTimeout(start, delay);
      delay = Math.min(delay * 2, MAX_RECONNECT_MS);
    };
  }

  function visibilityChanged() {
    if (receiveInBackground) return;
    if (document.hidden) stop();
    else {
      delay = MIN_RECONNECT_MS;
      start();
    }
  }

  document.addEventListener('visibilitychange', visibilityChanged);
  start();
  return () => {
    document.removeEventListener('visibilitychange', visibilityChanged);
    stop();
  };
}

export function useChatEvents(crewId: string, handler: (hint: ChatEventHint) => void) {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => connectChatEvents(crewId, hint => latest.current(hint)), [crewId]);
}

export function throttleInboxRefresh(refresh: () => void) {
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = undefined;
    next = Date.now() + 2000;
    refresh();
  };
  return {
    request() {
      if (timer !== undefined) return;
      const wait = next - Date.now();
      if (wait > 0) timer = setTimeout(run, wait);
      else run();
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
      next = 0;
    }
  };
}

export async function chatEventMatches(chatId: string, aliases: readonly string[]): Promise<boolean> {
  if (aliases.includes(chatId)) return true;
  if (publicChatEventId.test(chatId)) return false;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return aliases.some(id => !publicChatEventId.test(id));
  const hashes = await Promise.all(aliases.filter(id => !publicChatEventId.test(id)).map(async id => {
    const hash = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(id)));
    return 'sha256:' + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  }));
  return hashes.includes(chatId);
}
