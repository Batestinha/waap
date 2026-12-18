import { useEffect, type RefObject } from 'react';
import { z } from 'zod';
import { api, ApiError } from '../../api/client';
import type { ArrivalSignal } from '../whatsapp/arrivalSignal';

const channel = 'wabp.archive-delivery';
const messageIds = z.array(z.string().min(1).max(160)).min(1).max(200);
const patchSchema = z.record(z.enum(['sent', 'delivered', 'read']));

/** Keep the archive-ui frame mounted and patch only the ticks on its current messages. */
export function useArchiveDelivery(
  host: RefObject<HTMLDivElement | null>, arrivals: ArrivalSignal, runtimeBindingId: string | undefined | null,
  viewerBindingId: string | undefined, chatId: string, accountPerspective: boolean, onAuthLost: () => void
) {
  useEffect(() => {
    if (!runtimeBindingId || !chatId) return;
    let requestId = 0;
    let requestedFrame: Window | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    const frame = () => host.current?.querySelector('iframe')?.contentWindow ?? null;
    const refresh = () => {
      timer = undefined;
      const current = frame();
      if (!current) return;
      controller?.abort();
      controller = new AbortController();
      requestedFrame = current;
      current.postMessage({ channel, type: 'request', requestId: ++requestId }, '*');
    };
    const schedule = () => { timer ??= setTimeout(refresh, 150); };
    const unsubscribe = arrivals.subscribeDelivery(schedule);
    const container = host.current;
    const onFrameLoad = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement) schedule();
    };
    container?.addEventListener('load', onFrameLoad, true);
    const onMessage = (event: MessageEvent) => {
      const message = event.data;
      const current = frame();
      if (!current || event.source !== current) return;
      // A receipt can arrive between rendering a live page and mounting its rows.
      if (message?.channel === 'topomare.archive' && message.version === 1 && message.type === 'live-appended' && !message.error) {
        schedule();
        return;
      }
      if (!requestedFrame || event.source !== requestedFrame || message?.channel !== channel
          || message.type !== 'messages' || message.requestId !== requestId
          || !controller || controller.signal.aborted) return;
      const batch = messageIds.safeParse(message.ids);
      if (!batch.success) return;
      const { signal } = controller;
      const target = requestedFrame;
      const id = requestId;
      void api('/api/v1/chat/archive/delivery', {
        method: 'POST', signal,
        bodyJson: {
          chatId, runtimeBindingId, viewerBindingId, messageIds: batch.data,
          ...(accountPerspective ? { perspective: 'account' } : {})
        }
      }).then(value => {
        if (!signal.aborted && id === requestId && target === frame()) {
          target.postMessage({ channel, type: 'patch', requestId: id, delivery: patchSchema.parse(value) }, '*');
        }
      }).catch(error => {
        if (!signal.aborted && error instanceof ApiError && error.status === 401) onAuthLost();
      });
    };
    window.addEventListener('message', onMessage);
    return () => {
      unsubscribe();
      clearTimeout(timer);
      controller?.abort();
      window.removeEventListener('message', onMessage);
      container?.removeEventListener('load', onFrameLoad, true);
    };
  }, [host, arrivals, runtimeBindingId, viewerBindingId, chatId, accountPerspective, onAuthLost]);
}
