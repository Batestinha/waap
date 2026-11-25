import type { MessageSlotAttachment } from '../../../../../../packages/plugin-sdk/src/message-slot';

export interface AttachmentPreviewItem {
  id: string;
  url: string;
  label: string;
  kind: 'image' | 'video' | 'audio';
}

export function attachmentPreviewItems(
  runtimeBindingId: string,
  row: Pick<MessageSlotAttachment, 'kind' | 'mediaId' | 'mimeType' | 'filename' | 'packName' | 'packMediaIds'>,
  urlFor: (mediaId: string) => string = mediaId => `/api/v1/whatsapp/attachments/${mediaId}?runtimeBindingId=${encodeURIComponent(runtimeBindingId)}`
): AttachmentPreviewItem[] {
  if (row.kind === 'sticker-pack') {
    return (row.packMediaIds ?? []).map((id, index) => ({
      id,
      url: urlFor(id),
      label: `${row.packName || 'Sticker pack'}, sticker ${index + 1}`,
      kind: 'image'
    }));
  }
  if (!row.mediaId) return [];
  const video = row.kind === 'video' || row.kind === 'video-note' || (row.kind === 'gif' && row.mimeType?.startsWith('video/') === true);
  const audio = row.kind === 'audio' || row.kind === 'voice';
  const image = row.kind === 'sticker' || row.kind === 'image' || (row.kind === 'gif' && !video);
  if (!image && !video && !audio) return [];
  return [{
    id: row.mediaId,
    url: urlFor(row.mediaId),
    label: row.filename || (row.kind === 'sticker' ? 'Sticker' : 'Attachment'),
    kind: video ? 'video' : audio ? 'audio' : 'image'
  }];
}
