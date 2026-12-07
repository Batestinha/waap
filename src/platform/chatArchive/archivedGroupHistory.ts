import type {
  ArchivedGroupHistoryMediaKind,
  ArchivedGroupHistoryMessage,
  ReadArchivedGroupHistory
} from '../transport/groupHistoryBundle';
import type { ChatArchiveService } from './chatArchiveService';
import { normalizeChatArchiveMessageType } from './chatArchiveVisibility';

const TEXT_TYPES = new Set(['chat', 'text', 'conversation', 'extended_text', 'extended_text_message', 'extendedtextmessage']);
const MEDIA_KINDS: Readonly<Record<string, ArchivedGroupHistoryMediaKind>> = {
  image: 'image', video: 'video', audio: 'audio', ptt: 'ptt', document: 'document', sticker: 'sticker'
};
/** WhatsApp can send photos, videos and voice messages view-once. These need the archive's record that they were not. */
const VIEW_ONCE_CAPABLE = new Set<ArchivedGroupHistoryMediaKind>(['image', 'video', 'ptt']);

/**
 * What the archive can give a native group-history share: plain text, and messages with one retained file.
 * Polls, events, locations, contacts and other structured content stay out, as do view-once-capable media the
 * archive has no view-once record for (everything archived before that record existed).
 */
export function archivedGroupHistoryReader(
  archive: Pick<ChatArchiveService, 'groupHistoryShareCandidates' | 'getMediaDownload'>,
  now: () => Date = () => new Date()
): ReadArchivedGroupHistory {
  return async (group, window) => {
    const candidates = await archive.groupHistoryShareCandidates({ chatId: group, ...window, now: now() });
    const messages: ArchivedGroupHistoryMessage[] = [];
    for (const { message, viewOnce } of candidates) {
      if (message.payload || message.nativeContent || message.objectView || message.pollState) continue;
      const base = {
        id: message.waMsgId, ...(message.authorWid ? { authorWid: message.authorWid } : {}), fromMe: message.fromMe,
        timestamp: message.timestamp, text: message.bodyText
      };
      const type = normalizeChatArchiveMessageType(message.messageType);
      if (TEXT_TYPES.has(type)) {
        if (!message.hasMedia && message.bodyText.trim()) messages.push(base);
        continue;
      }
      const kind = MEDIA_KINDS[type];
      if (!kind || (VIEW_ONCE_CAPABLE.has(kind) && viewOnce !== false)) continue;
      const files = (message.media ?? []).filter((media) => media.hasBinary);
      const file = files.length === 1 ? files[0]! : undefined;
      if (!file?.mimeType) continue;
      messages.push({
        ...base,
        media: {
          kind, mimeType: file.mimeType,
          ...(file.filename ? { filename: file.filename } : {}),
          ...(typeof file.sizeBytes === 'number' ? { sizeBytes: file.sizeBytes } : {}),
          // The download re-checks redaction, expiry and suppression at upload time.
          read: async () => (await archive.getMediaDownload(file.id, now()))?.buffer ?? null
        }
      });
    }
    return messages.slice(0, window.limit);
  };
}
