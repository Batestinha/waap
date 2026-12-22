import { useEffect, useRef, useState } from 'react';
import { api, withQueryParams } from '../../api/client';

export interface OpeningUnread {
  marker: string;
  count: number;
  archiveBindingId?: string;
  page?: { messageId: string; cursor: string | null; page: number; snapshot: string } | null;
}

export function decorateOpeningUnread(html: string, unread: OpeningUnread | null | undefined, position: boolean, messageId?: string) {
  if (!unread) return html;
  const marker = Date.parse(unread.marker);
  const { count } = unread;
  if (!Number.isFinite(marker) || !Number.isSafeInteger(count) || count <= 0) return html;
  const anchor = messageId && /^[a-zA-Z0-9_-]+$/u.test(messageId) ? `data-archive-unread-anchor="${messageId}" ` : '';
  return html.replace('<html ',
    `<html data-archive-unread-marker="${marker}" data-archive-unread-count="${count}" data-archive-unread-position="${position}" ${anchor}`);
}

export interface ChatOpening { unread: OpeningUnread | null; members: string[] }

export function useChatOpening(crewId: string, chatId: string, runtimeBindingId: string) {
  const opening = useRef({ crewId, chatId, runtimeBindingId });
  if (opening.current.crewId !== crewId || opening.current.chatId !== chatId || (!chatId.endsWith('@g.us') && opening.current.runtimeBindingId !== runtimeBindingId) || !opening.current.runtimeBindingId) {
    opening.current = { crewId, chatId, runtimeBindingId };
  }
  const target = opening.current;
  const [snapshot, setSnapshot] = useState<{ target: typeof target; opening: ChatOpening }>();
  useEffect(() => {
    if (!target.crewId || !target.chatId || !target.runtimeBindingId) return;
    const controller = new AbortController();
    const settle = (opening: ChatOpening) => {
      if (!controller.signal.aborted) setSnapshot({ target, opening });
    };
    void api<ChatOpening>(withQueryParams('/api/v1/whatsapp/opening-unread', target),
      { signal: controller.signal }).then(settle, () => settle({ unread: null, members: [] }));
    return () => controller.abort();
  }, [target]);
  return snapshot?.target === target ? snapshot.opening : undefined;
}
