import { useEffect, type RefObject } from 'react';
import { z } from 'zod';
import { archiveChannel } from '../../../../../integrations/archiveClient';
import { api, ApiError } from '../../api/client';
import type { ArrivalSignal } from '../whatsapp/arrivalSignal';

const channel = 'wabp.archive-delivery';
const messageIds = z.array(z.string().min(1).max(160)).min(1).max(200);
const avatarPatchSchema = z.record(z.string().nullable());
const patchSchema = z.record(z.enum(['sent', 'delivered', 'read']));
const markedPatchSchema = z.object({
  delivery: patchSchema,
  marks: z.record(z.object({ starred: z.boolean(), pinExpiresAt: z.string().datetime().nullable() })),
  pollSelections: z.record(z.array(z.object({ id: z.string().optional(), name: z.string().optional(), ordinal: z.number().optional() })))
});

/** Patch the current messages in the mounted archive frame. */
export function useArchiveDelivery(
  host: RefObject<HTMLDivElement | null>, arrivals: ArrivalSignal, runtimeBindingId: string | undefined | null,
  viewerBindingId: string | undefined, chatId: string, accountPerspective: boolean, onAuthLost: () => void
) {
  useEffect(() => {
    if (!runtimeBindingId || !chatId) return;
    let requestId = 0;
    let avatarRequestId = 0;
    let avatarController: AbortController | undefined;
    let requestedFrame: Window | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let refreshAll = false;
    let inFlight: string[] | null | undefined;
    const touched = new Set<string>();
    const frame = () => host.current?.querySelector('iframe')?.contentWindow ?? null;
    const refresh = () => {
      timer = undefined;
      const current = frame();
      if (!current) return;
      controller?.abort();
      controller = new AbortController();
      requestedFrame = current;
      for (const id of inFlight ?? []) touched.add(id);
      inFlight = refreshAll ? null : [...touched];
      current.postMessage({ channel, type: 'request', requestId: ++requestId,
        ...(inFlight ? { ids: inFlight } : {}) }, '*');
      refreshAll = false;
      touched.clear();
    };
    const schedule = (messageId?: string) => {
      if (messageId) touched.add(messageId);
      else refreshAll = true;
      timer ??= setTimeout(refresh, 150);
    };
    const unsubscribe = arrivals.subscribeDelivery(schedule);
    const unsubscribeAvatars = arrivals.subscribeAvatars(() => {
      avatarController?.abort();
      avatarController = new AbortController();
      frame()?.postMessage({ channel, type: 'request-avatars', requestId: ++avatarRequestId }, '*');
    });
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
      if (message?.channel === archiveChannel && message.version === 1 && message.type === 'live-appended' && !message.error) {
        schedule();
        return;
      }
      if (message?.channel === channel && message.type === 'avatar-messages' &&
          message.requestId === avatarRequestId && avatarController && !avatarController.signal.aborted) {
        const batch = messageIds.safeParse(message.ids);
        if (!batch.success || batch.data.length > 100) return;
        const { signal } = avatarController;
        const id = avatarRequestId;
        void api('/api/v1/chat/archive/delivery', {
          method: 'POST', signal, bodyJson: {
            chatId, runtimeBindingId, viewerBindingId, messageIds: batch.data, avatars: true,
            ...(accountPerspective ? { perspective: 'account' } : {})
          }
        }).then(value => {
          if (!signal.aborted && current === frame()) current.postMessage({
            channel, type: 'patch-avatars', requestId: id, avatars: avatarPatchSchema.parse(value)
          }, '*');
        }).catch(error => {
          if (!signal.aborted && error instanceof ApiError && error.status === 401) onAuthLost();
        });
        return;
      }
      if (!requestedFrame || event.source !== requestedFrame || message?.channel !== channel
          || message.type !== 'messages' || message.requestId !== requestId
          || !controller || controller.signal.aborted) return;
      const batch = messageIds.safeParse(message.ids);
      if (!batch.success) return;
      const { signal } = controller;
      const includeMarks = message.includeMarks === true && Boolean(viewerBindingId);
      const target = requestedFrame;
      const id = requestId;
      void api('/api/v1/chat/archive/delivery', {
        method: 'POST', signal,
        bodyJson: {
          chatId, runtimeBindingId, viewerBindingId, messageIds: batch.data,
          ...(includeMarks ? { includeMarks: true } : {}),
          ...(accountPerspective ? { perspective: 'account' } : {})
        }
      }).then(value => {
        if (!signal.aborted && id === requestId && target === frame()) {
          const patch = includeMarks ? markedPatchSchema.parse(value) : { delivery: patchSchema.parse(value) };
          inFlight = undefined;
          target.postMessage({ channel, type: 'patch', requestId: id, ...patch }, '*');
        }
      }).catch(error => {
        if (!signal.aborted && error instanceof ApiError && error.status === 401) onAuthLost();
      });
    };
    window.addEventListener('message', onMessage);
    return () => {
      unsubscribe();
      unsubscribeAvatars();
      avatarController?.abort();
      clearTimeout(timer);
      controller?.abort();
      window.removeEventListener('message', onMessage);
      container?.removeEventListener('load', onFrameLoad, true);
    };
  }, [host, arrivals, runtimeBindingId, viewerBindingId, chatId, accountPerspective, onAuthLost]);
}
