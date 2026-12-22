import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, withQueryParams } from '../../api/client';
import type { RuntimeContextSelection } from '../../types';
import { connectChatEvents } from '../whatsapp/useChatEvents';
import { readableChatTitle } from '../whatsapp/conversationDirectory';
import { createChatNoticeLedger, previewText, useChatNotificationPreferences, type ChatNotice } from './chatNotifications';

export function ChatNotifications({ path, runtimeContext }: { path: string; runtimeContext: RuntimeContextSelection }) {
  const { owner, preferences } = useChatNotificationPreferences();
  const location = useLocation();
  const navigate = useNavigate();
  const bots = useRef(runtimeContext.state?.bots ?? []);
  bots.current = runtimeContext.state?.bots ?? [];
  const params = new URLSearchParams(location.search);
  const chatId = location.pathname === path && (params.get('panel') ?? 'chat') === 'chat' ? params.get('chatId') : null;
  const navigateTo = useRef(navigate);
  navigateTo.current = navigate;
  const currentChat = useRef<string | null>(chatId);
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  currentChat.current = chatId;
  const view = useRef<(chatId: string) => void>(() => undefined);

  useEffect(() => {
    if (!owner || !preferences.enabled || !path || !navigator.locks) return;
    const key = 'wabp.chat-notices.' + owner;
    const ledger = createChatNoticeLedger(localStorage, key, run => navigator.locks.request(key, run));
    const selected = () => currentChat.current && !document.hidden ? [currentChat.current] : [];
    const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(key);
    const start = Date.now();
    const baseTitle = document.title;
    const controller = new AbortController();
    const pending = new Map<string, { viewers: string[]; resolve: (addresses: string[]) => void; timer: ReturnType<typeof setTimeout> }>();
    function title() {
      const count = ledger.count();
      document.title = count ? '(' + count + ') ' + baseTitle : baseTitle;
    }
    if (channel) channel.onmessage = event => {
      const data = event.data;
      if (data?.kind === 'query' && typeof data.id === 'string') {
        const [id] = selected();
        if (id) channel.postMessage({ kind: 'view', id: data.id, chatId: id });
      } else if (data?.kind === 'view' && typeof data.chatId === 'string') {
        pending.get(data.id)?.viewers.push(data.chatId);
      }
    };
    function visibleChats() {
      if (!channel) return Promise.resolve(selected());
      const id = crypto.randomUUID();
      return new Promise<string[]>(resolve => {
        const viewers = selected();
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve([...viewers, ...selected()]);
        }, 120);
        pending.set(id, { viewers, resolve, timer });
        channel.postMessage({ kind: 'query', id });
      });
    }
    view.current = id => { void ledger.view([id]).then(title).catch(() => undefined); };
    const updateView = () => { for (const id of selected()) view.current(id); };
    document.addEventListener('visibilitychange', updateView);
    window.addEventListener('storage', title);
    updateView();
    title();
    function desktopNotice(notice: ChatNotice) {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const language = navigator.language.startsWith('pt') ? 'pt' : 'en';
      const { hidePreview, sound } = preferencesRef.current;
      try {
        const desktop = new Notification(readableChatTitle(notice.title, notice.chatId), {
          tag: key + ':' + notice.messageId, silent: !sound,
          ...(hidePreview ? {} : { body: previewText(notice.preview, language) })
        });
        desktop.onclick = () => {
          const next = new URLSearchParams({ runtimeBindingId: notice.runtimeBindingId, chatId: notice.chatId, as: notice.runtimeBindingId });
          navigateTo.current(path + '?' + next);
          window.focus();
          desktop.close();
        };
      } catch { /* The browser may refuse desktop notifications. */ }
    }
    const inFlight = new Map<string, { trailing: boolean }>();
    const stop = connectChatEvents(undefined, hint => {
      if (hint.kind !== 'presence') window.dispatchEvent(new Event('waap:chat-activity'));
      if (hint.kind !== 'message') return;
      const bot = bots.current.find(candidate => candidate.runtimeBindingId === hint.bindingId);
      if (!bot) return;
      const crewId = bot.crew?.crewId ?? hint.bindingId;
      const requestKey = hint.bindingId + '|' + hint.chatId;
      const existing = inFlight.get(requestKey);
      if (existing) { existing.trailing = true; return; }
      const job = { trailing: false };
      inFlight.set(requestKey, job);
      void (async () => {
        do {
          job.trailing = false;
          const notices = await api<ChatNotice[]>(withQueryParams('/api/v1/whatsapp/incoming-notice', {
            crewId, bindingId: hint.bindingId, chatId: hint.chatId, after: new Date(start).toISOString()
          }), { signal: controller.signal });
          if (!notices.length || controller.signal.aborted) continue;
          const viewers = await visibleChats();
          for (const notice of notices.reverse()) {
            if (controller.signal.aborted || !await ledger.accept(notice, [...viewers, ...selected()])) continue;
            if (controller.signal.aborted) return;
            desktopNotice(notice);
            title();
          }
        } while (job.trailing && !controller.signal.aborted);
      })().catch(() => undefined).finally(() => inFlight.delete(requestKey));
    }, true);
    return () => {
      stop();
      controller.abort();
      view.current = () => undefined;
      document.removeEventListener('visibilitychange', updateView);
      window.removeEventListener('storage', title);
      channel?.close();
      for (const item of pending.values()) { clearTimeout(item.timer); item.resolve([]); }
      pending.clear();
      document.title = baseTitle;
    };
  }, [owner, preferences.enabled, path]);

  useEffect(() => { if (chatId) view.current(chatId); }, [chatId]);
  return null;
}
