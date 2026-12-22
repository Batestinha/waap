import { useEffect, useRef, type RefObject } from 'react';
import { whatsAppTextHtml } from '../../../../../integrations/archiveFormatting';
import type { PendingTranscript } from '../whatsapp/usePendingSends';

const channel = 'wabp.archive-pending';

export function usePendingTranscript(host: RefObject<HTMLDivElement | null>, model: PendingTranscript | undefined) {
  const current = useRef(model);
  current.current = model;
  const post = useRef(() => {});
  const enabled = Boolean(model);
  useEffect(() => {
    if (!enabled) return;
    const container = host.current;
    const frame = () => container?.querySelector('iframe')?.contentWindow;
    post.current = () => {
      const value = current.current;
      if (!value) return;
      frame()?.postMessage({ channel, type: 'pending', bot: value.bot, sender: value.sender, rows: value.messages.map(row => ({
        ...row,
        textHtml: whatsAppTextHtml(row.text),
        quote: row.quote ? { ...row.quote, textHtml: row.quote.text ? whatsAppTextHtml(row.quote.text, { inline: true, links: false }) : '' } : undefined
      })) }, '*');
    };
    const load = (event: Event) => { if (event.target instanceof HTMLIFrameElement) post.current(); };
    const receive = (event: MessageEvent) => {
      if (!frame() || event.source !== frame() || event.data?.channel !== channel) return;
      const { requestId, type } = event.data;
      if (type === 'ready') { post.current(); return; }
      if (typeof requestId !== 'string' || !current.current?.messages.some(row => row.requestId === requestId)) return;
      if (type === 'match') current.current.match(requestId);
      if (type === 'dismiss') current.current.dismiss(requestId);
      if (type === 'retry') current.current.retry(requestId);
    };
    container?.addEventListener('load', load, true);
    window.addEventListener('message', receive);
    return () => {
      container?.removeEventListener('load', load, true);
      window.removeEventListener('message', receive);
      post.current = () => {};
    };
  }, [host, enabled]);
  useEffect(() => { post.current(); }, [model]);
}
