import type { TrackSend } from './usePendingSends';
import { api, withQueryParams } from '../../api/client';
import type { OperatorContent } from '../../../../whatsappOperations';
import { mentionedWids, type ComposerValue } from './composerDocument';
import { composerFileKind } from './composerFiles';
import { albumMemberBytes, preparePhoto } from './photoFiles';
import { waitForDeliveryCheck } from './voiceMessages';

export const mediaTrayLimit = 10;
const uploadLimit = 100 * 1024 * 1024;
const albumTypes = new Set(['image/jpeg', 'image/png', 'video/mp4']);

export type MediaQuote = { quotedMessageId?: string; quotedChatId?: string };
type Target = { runtimeBindingId: string; chatId: string };

export interface TrayItem {
  id: string;
  file: File;
  caption: ComposerValue;
  kind: 'media' | 'document';
  hd: boolean;
  gif?: boolean;
  prepared?: File | undefined;
  attachmentId?: string;
}
interface TrayMessage {
  requestId: string;
  items: TrayItem[];
  album: boolean;
  quote: MediaQuote;
  viewOnce: boolean;
  outboxId?: string;
  failed?: boolean;
}
export interface MediaTrayDraft {
  items: TrayItem[];
  selected: string;
  original?: { id: string; caption: ComposerValue } | undefined;
  viewOnce: boolean;
  error?: string | undefined;
  unreadable?: string | undefined;
  plan?: TrayMessage[] | undefined;
}

export const emptyCaption: ComposerValue = { text: '', tokens: [], mentionAll: false };

export function addTrayFiles(draft: MediaTrayDraft | undefined, files: File[], caption: ComposerValue, pt: boolean,
  options?: { document?: boolean; gif?: boolean }): MediaTrayDraft | undefined {
  if (draft?.plan || !files.length) return draft;
  const items = draft?.items ?? [];
  const available = files.filter(file => file.size > 0 && file.size <= uploadLimit);
  const added = available.slice(0, mediaTrayLimit - items.length).map((file, index): TrayItem => ({
    id: crypto.randomUUID(), file, kind: options?.document ? 'document' : composerFileKind(file),
    caption: !draft && index === 0 ? caption : emptyCaption, hd: false, ...(options?.gif ? { gif: true } : {})
  }));
  const first = added[0];
  const next = [...items, ...added];
  const current = draft ?? (first && { selected: first.id, original: { id: first.id, caption }, viewOnce: false });
  if (!current) return undefined;
  return {
    ...current, items: next, viewOnce: next.length === 1 && current.viewOnce,
    error: available.length > added.length ? (pt ? 'Podes enviar até 10 ficheiros de cada vez.' : 'You can send up to 10 files at a time.')
      : available.length < files.length ? (pt ? 'Escolhe ficheiros não vazios até 100 MiB.' : 'Choose non-empty files up to 100 MiB.') : undefined
  };
}

export function reorderTrayItems<T>(items: T[], from: number, to: number) {
  if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return items;
  const reordered = [...items];
  reordered.splice(to, 0, ...reordered.splice(from, 1));
  return reordered;
}

export function isTrayPhoto(item: TrayItem) {
  return item.kind === 'media' && item.file.type.startsWith('image/') && item.file.type !== 'image/gif';
}

export function canViewOnce(items: TrayItem[]) {
  const item = items[0];
  return items.length === 1 && Boolean(item && !item.gif && (isTrayPhoto(item) ||
    (item.kind === 'media' && item.file.type.startsWith('video/'))));
}

export function buildTrayPlan(items: TrayItem[], quote: MediaQuote, viewOnce: boolean, albums: boolean): TrayMessage[] {
  const eligible = items.filter(item => {
    const file = item.prepared ?? item.file;
    return item.kind === 'media' && !item.gif && albumTypes.has(file.type) && file.size <= albumMemberBytes;
  });
  const grouped = albums && eligible.length > 1 ? eligible : [];
  return items.flatMap((item): TrayMessage[] => {
    if (grouped.includes(item) && item !== grouped[0]) return [];
    const album = item === grouped[0];
    return [{ requestId: crypto.randomUUID(), items: album ? grouped : [item], album, quote: {}, viewOnce }];
  }).map((message, index) => index === 0 ? { ...message, quote } : message);
}

function captionFields(value: ComposerValue) {
  const wids = mentionedWids(value.tokens);
  return { ...(value.text ? { caption: value.text } : {}),
    ...(value.text.trim() && (wids.length || value.mentionAll) ? { mentionedWids: wids, mentionAll: value.mentionAll } : {}) };
}

function trayContent(message: TrayMessage): OperatorContent {
  if (message.album) return {
    kind: 'album', attachmentIds: message.items.map(item => item.attachmentId!),
    itemCaptions: message.items.map(item => captionFields(item.caption)), ...message.quote
  };
  const item = message.items[0]!;
  return {
    kind: item.kind, attachmentId: item.attachmentId!, ...captionFields(item.caption), ...message.quote,
    ...(item.gif && item.file.type.startsWith('video/') ? { gif: true } : {}),
    ...(message.viewOnce ? { viewOnce: true } : {})
  };
}

export class UnreadableTrayPhoto extends Error {
  constructor(readonly id: string) { super('Could not open photo.'); }
}

export async function prepareTrayItems(items: TrayItem[], signal: AbortSignal) {
  for (const item of items) {
    signal.throwIfAborted();
    if (isTrayPhoto(item) && !item.prepared) {
      try {
        const file = await preparePhoto(item.file, item.hd);
        signal.throwIfAborted();
        item.prepared = file;
      } catch {
        signal.throwIfAborted();
        throw new UnreadableTrayPhoto(item.id);
      }
    }
  }
}

export async function sendTrayMessage(target: Target, message: TrayMessage, pt: boolean, signal: AbortSignal, queued: () => void, trackSend?: TrackSend) {
  if (trackSend) {
    const send = async () => {
      const tracking = trackSend(message.requestId, trayContent(message), send);
      try {
        const outboxId = await queueTrayMessage(target, message, pt);
        tracking.queued(outboxId);
        queued();
      } catch (error) { tracking.failed(error); }
    };
    return send();
  }
  await queueTrayMessage(target, message, pt, signal);
  signal.throwIfAborted();
  queued();
  const path = withQueryParams('/api/v1/whatsapp/delivery', { ...target, outboxId: message.outboxId });
  while (true) {
    const rows = await api<Array<{ id: string; status: string; lastError: string | null }>>(path, { signal });
    const row = rows.find(item => item.id === message.outboxId);
    if (!row) throw new Error(pt ? 'Não foi possível confirmar a entrega.' : 'Could not confirm delivery.');
    if (row.status === 'SENT') return;
    if (row.status === 'FAILED') {
      message.failed = true;
      throw new Error(row.lastError || (pt ? 'Não foi possível enviar os anexos.' : 'Could not send the attachments.'));
    }
    await waitForDeliveryCheck(signal);
  }
}

async function queueTrayMessage(target: Target, message: TrayMessage, pt: boolean, signal?: AbortSignal): Promise<string> {
  for (const item of message.items) {
    signal?.throwIfAborted();
    if (item.attachmentId) continue;
    const file = item.prepared ?? item.file;
    const stored = await api<{ id: string }>(withQueryParams('/api/v1/whatsapp/attachments', {
      runtimeBindingId: target.runtimeBindingId, filename: file.name,
      mimeType: file.type.split(';')[0] || 'application/octet-stream'
    }), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file, ...(signal ? { signal } : {}) });
    item.attachmentId = stored.id;
  }
  if (!message.outboxId || message.failed) {
    const result = await api<{ outboxId: string }>('/api/v1/whatsapp/messages', {
      method: 'POST', bodyJson: {
        ...target, requestId: message.requestId, content: trayContent(message),
        ...(message.failed ? { retryFailedMedia: true } : {})
      }, ...(signal ? { signal } : {})
    });
    if (!result.outboxId) throw new Error(pt ? 'Não foi possível confirmar o envio.' : 'Could not confirm the send.');
    message.outboxId = result.outboxId;
    message.failed = false;
  }
  return message.outboxId;
}
