import type {
  ArchivedGroupHistoryMediaKind,
  ArchivedGroupHistoryMessage,
  ReadArchivedGroupHistory
} from '../transport/groupHistoryBundle';
import type { ChatArchiveNativeHistoryCount } from '../../../packages/plugin-sdk/src/chat-archive';
import type { ChatArchiveMediaSummary, ChatArchiveService, GroupHistoryShareCandidate } from './chatArchiveService';
import { normalizeChatArchiveMessageType } from './chatArchiveVisibility';

const TEXT_TYPES = new Set(['chat', 'text', 'conversation', 'extended_text', 'extended_text_message', 'extendedtextmessage']);
const MEDIA_KINDS: Readonly<Record<string, ArchivedGroupHistoryMediaKind>> = {
  image: 'image', video: 'video', audio: 'audio', ptt: 'ptt', document: 'document', sticker: 'sticker'
};
/** WhatsApp can send photos, videos and voice messages view-once. These need the archive's record that they were not. */
const VIEW_ONCE_CAPABLE = new Set<ArchivedGroupHistoryMediaKind>(['image', 'video', 'ptt']);
/** WhatsApp shares at most 100 messages from the 14 days before a member joined. */
const SHARE_LIMIT = 100;
const SHARE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

type ShareContent = { kind: 'text' } | { kind: ArchivedGroupHistoryMediaKind; file: ChatArchiveMediaSummary & { mimeType: string } };

/**
 * What a share would carry for one candidate: plain text, or a message with one retained file.
 * Polls, events, locations, contacts and other structured content stay out, as do view-once-capable media the
 * archive has no view-once record for (everything archived before that record existed).
 */
function shareContent({ message, viewOnce }: GroupHistoryShareCandidate): ShareContent | undefined {
  if (message.payload || message.nativeContent || message.objectView || message.pollState) return undefined;
  const type = normalizeChatArchiveMessageType(message.messageType);
  if (TEXT_TYPES.has(type)) return !message.hasMedia && message.bodyText.trim() ? { kind: 'text' } : undefined;
  const kind = MEDIA_KINDS[type];
  if (!kind || (VIEW_ONCE_CAPABLE.has(kind) && viewOnce !== false)) return undefined;
  const files = (message.media ?? []).filter((media) => media.hasBinary);
  const file = files.length === 1 ? files[0]! : undefined;
  return file?.mimeType ? { kind, file: { ...file, mimeType: file.mimeType } } : undefined;
}

const carriable = (candidate: GroupHistoryShareCandidate) => shareContent(candidate) !== undefined;

/** What the archive can give a native group-history share. */
export function archivedGroupHistoryReader(
  archive: Pick<ChatArchiveService, 'groupHistoryShareCandidates' | 'getMediaDownload'>,
  now: () => Date = () => new Date()
): ReadArchivedGroupHistory {
  return async (group, window) => {
    const candidates = await archive.groupHistoryShareCandidates({ chatId: group, ...window, now: now(), accept: carriable });
    const messages: ArchivedGroupHistoryMessage[] = [];
    for (const candidate of candidates) {
      const content = shareContent(candidate);
      if (!content) continue;
      const { message } = candidate;
      const base = {
        id: message.waMsgId, ...(message.authorWid ? { authorWid: message.authorWid } : {}), fromMe: message.fromMe,
        timestamp: message.timestamp, text: message.bodyText
      };
      if (!('file' in content)) {
        messages.push(base);
        continue;
      }
      const { kind, file } = content;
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

/**
 * How many archived messages one native history share could carry for a member who joined at `until`: the share's
 * own archive read, window and limit, without reading any file. A share can carry fewer, when an upload fails, or
 * more, when the bot still holds contacts or locations in its own message cache.
 */
export async function countArchivedGroupHistory(
  archive: Pick<ChatArchiveService, 'groupHistoryShareCandidates'>, chatId: string, until: Date, now: Date = new Date()
): Promise<ChatArchiveNativeHistoryCount> {
  const since = new Date(until.getTime() - SHARE_WINDOW_MS);
  // One more than a share carries tells whether more qualify.
  const candidates = await archive.groupHistoryShareCandidates({ chatId, since, until, limit: SHARE_LIMIT + 1, now, accept: carriable });
  return { messageCount: Math.min(candidates.length, SHARE_LIMIT), limit: SHARE_LIMIT, overLimit: candidates.length > SHARE_LIMIT, since, until };
}
