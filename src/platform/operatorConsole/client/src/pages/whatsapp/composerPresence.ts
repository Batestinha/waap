import { useEffect, useMemo } from 'react';
import { api } from '../../api/client';

type PresenceKind = 'typing' | 'recording' | 'clear-presence';
const REPEAT_MS = 10_000;
const IDLE_MS = 5000;

export function createComposerPresence(send: (kind: PresenceKind) => void, now = Date.now) {
  let activity: 'typing' | 'recording' | undefined;
  let lastTyping = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    clearTimeout(timer);
    if (!activity) return;
    activity = undefined;
    send('clear-presence');
  }
  return {
    stop,
    edit(text: string) {
      if (!text.trim()) {
        stop();
        return;
      }
      clearTimeout(timer);
      if (now() - lastTyping >= REPEAT_MS) {
        activity = 'typing';
        lastTyping = now();
        send('typing');
      }
      timer = setTimeout(stop, IDLE_MS);
    },
    record() {
      clearTimeout(timer);
      activity = 'recording';
      send('recording');
      timer = setInterval(() => send('recording'), REPEAT_MS);
    }
  };
}

export function stopPresenceOnHide(presence: { stop(): void }, page: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>,
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>) {
  function hide() { if (page.hidden) presence.stop(); }
  page.addEventListener('visibilitychange', hide);
  window.addEventListener('pagehide', presence.stop);
  return () => {
    page.removeEventListener('visibilitychange', hide);
    window.removeEventListener('pagehide', presence.stop);
    presence.stop();
  };
}

export function useComposerPresence(runtimeBindingId: string, chatId: string, enabled: boolean) {
  const presence = useMemo(() => createComposerPresence(kind => {
    void api('/api/v1/whatsapp/composer-presence', {
      method: 'POST', keepalive: kind === 'clear-presence', bodyJson: { runtimeBindingId, chatId, kind }
    }).catch(() => undefined);
  }), [runtimeBindingId, chatId]);
  useEffect(() => stopPresenceOnHide(presence, document, window), [presence, enabled]);
  return {
    stop: presence.stop,
    edit(text: string) { if (enabled && !document.hidden) presence.edit(text); },
    record() { if (enabled && !document.hidden) presence.record(); }
  };
}
