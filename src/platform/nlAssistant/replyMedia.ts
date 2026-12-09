import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { DownloadedMedia, StickerPackInput } from '../transport/transportTypes';
import type { ChatArchiveMediaSummary, ChatArchiveSearchResult } from '../chatArchive/chatArchiveService';
import type { PluginAction } from '../pluginRuntime/runtime/pluginActionTypes';
import { conformStickerForPack } from '../transport/stickerPackConformance';
import { MAX_CONTACT_CARDS, MAX_CONTACT_PHONES } from '../transport/contactCards';
import { mediaKind, type AssistantMediaContent } from './messageContent';
import { assistantReplyFileName, ASSISTANT_REPLY_FILE_FORMATS, type AssistantReplyDelivery } from './replyDelivery';

/** A sticker in the bot account's WhatsApp favourites, described by the emojis its maker tagged it with. */
export interface AssistantFavoriteSticker {
  id: string;
  emojis: string[];
  animated: boolean;
}

export interface AssistantReplyMediaFile {
  buffer: Buffer;
  mimeType: string;
  fileName?: string | undefined;
  kind: AssistantMediaContent['kind'];
}

/** Where the assistant's native replies find their stickers and the media already in a conversation. */
export interface AssistantReplyMediaSource {
  favoriteStickers?(): Promise<AssistantFavoriteSticker[]>;
  favoriteSticker?(id: string): Promise<{ buffer: Buffer; mimeType: string }>;
  /**
   * The media of one message in this chat. `live` allows the transport's copy when the archive has none; it is set
   * only for the message being answered and the one it quotes, which are known to be in the chat.
   */
  messageMedia(input: { chatId: string; messageId: string; live: boolean }): Promise<AssistantReplyMediaFile | undefined>;
  /** The contact cards or text of an archived message in this chat, for a contact card made from it. */
  messageContacts?(input: { chatId: string; messageId: string }): Promise<AssistantReplyMessageContacts | undefined>;
}

export type AssistantReplyMessageContacts =
  | { kind: 'contacts'; contacts: Array<{ name: string; phones: string[] }> }
  | { kind: 'text'; text: string };

const MAX_FAVORITES = 60;
const FAVORITE_DESCRIBE_BUDGET_MS = 15_000;
const favoriteDescriptions = new Map<string, Omit<AssistantFavoriteSticker, 'id'>>();

/** The emojis a WhatsApp sticker carries in its WebP EXIF JSON (`{"emojis":[…]}`), and whether it is animated. */
export function describeSticker(buffer: Buffer): Omit<AssistantFavoriteSticker, 'id'> {
  let emojis: string[] = [];
  let animated = false;
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    for (let offset = 12; offset + 8 <= buffer.length;) {
      const fourCc = buffer.toString('ascii', offset, offset + 4);
      const size = buffer.readUInt32LE(offset + 4);
      const data = buffer.subarray(offset + 8, Math.min(buffer.length, offset + 8 + size));
      if (fourCc === 'ANIM') animated = true;
      if (fourCc === 'EXIF') emojis = exifEmojis(data);
      offset += 8 + size + (size % 2);
    }
  }
  return { emojis, animated };
}

function exifEmojis(data: Buffer): string[] {
  const text = data.toString('utf8');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { emojis?: unknown };
    return Array.isArray(parsed.emojis)
      ? parsed.emojis.filter((emoji): emoji is string => typeof emoji === 'string' && emoji.length > 0 && emoji.length <= 16).slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

export interface AssistantReplyMediaTransport {
  listFavoriteStickers?(offset?: number): Promise<{ items: Array<{ id: string }>; hasMore: boolean; nextOffset: number }>;
  getFavoriteSticker?(id: string): Promise<DownloadedMedia>;
  downloadMedia(messageId: string): Promise<DownloadedMedia | null>;
}

export interface AssistantReplyMediaArchive {
  findMessageByStanzaId(input: { chatId: string; messageId: string }): Promise<Pick<ChatArchiveSearchResult, 'messageType' | 'media' | 'bodyText' | 'payload'> | null>;
  getMediaDownload(mediaId: string): Promise<{ media: ChatArchiveMediaSummary; chatId: string; buffer: Buffer } | null>;
}

export function createAssistantReplyMediaSource(input: {
  transport: AssistantReplyMediaTransport;
  archive?: AssistantReplyMediaArchive | undefined;
  now?: () => number;
}): AssistantReplyMediaSource {
  const { transport, archive } = input;
  const now = input.now ?? Date.now;
  return {
    ...(transport.listFavoriteStickers && transport.getFavoriteSticker ? {
      async favoriteStickers() {
        const ids: string[] = [];
        for (let offset = 0; ids.length < MAX_FAVORITES;) {
          const page = await transport.listFavoriteStickers!(offset);
          ids.push(...page.items.map((item) => item.id));
          if (!page.hasMore || page.nextOffset <= offset) break;
          offset = page.nextOffset;
        }
        // Favourites are named by content hash, so each is downloaded and read once per runtime.
        const deadline = now() + FAVORITE_DESCRIBE_BUDGET_MS;
        for (const id of ids.slice(0, MAX_FAVORITES)) {
          if (favoriteDescriptions.has(id) || now() > deadline) continue;
          const media = await transport.getFavoriteSticker!(id).catch(() => undefined);
          if (media) favoriteDescriptions.set(id, describeSticker(media.buffer));
        }
        return ids.slice(0, MAX_FAVORITES).map((id) => ({ id, ...(favoriteDescriptions.get(id) ?? { emojis: [], animated: false }) }));
      },
      async favoriteSticker(id: string) {
        const media = await transport.getFavoriteSticker!(id);
        return { buffer: media.buffer, mimeType: media.mimeType };
      }
    } : {}),
    ...(archive ? {
      async messageContacts({ chatId, messageId }: { chatId: string; messageId: string }): Promise<AssistantReplyMessageContacts | undefined> {
        const archived = await archive.findMessageByStanzaId({ chatId, messageId }).catch(() => null);
        if (!archived) return undefined;
        if (archived.payload?.kind === 'contacts') {
          return { kind: 'contacts', contacts: archived.payload.contacts
            // Only numbers the card writes with their country code: a local one would be sent as a wrong international one.
            .map((contact) => ({ name: contact.displayName?.trim() ?? '', phones: internationalPhoneNumbers(contact.phones.join('\n')) }))
            .filter((contact) => contact.phones.length) };
        }
        return archived.bodyText.trim() ? { kind: 'text', text: archived.bodyText } : undefined;
      }
    } : {}),
    async messageMedia({ chatId, messageId, live }) {
      const archived = await archive?.findMessageByStanzaId({ chatId, messageId }).catch(() => null);
      const summary = archived?.media?.find((media) => media.hasBinary);
      if (archived && summary) {
        const download = await archive!.getMediaDownload(summary.id).catch(() => null);
        if (download && download.chatId === chatId) {
          const mimeType = download.media.mimeType ?? 'application/octet-stream';
          return { buffer: download.buffer, mimeType, fileName: download.media.filename ?? undefined, kind: mediaKind(archived.messageType, mimeType) };
        }
      }
      if (!live) return undefined;
      const media = await transport.downloadMedia(messageId).catch(() => null);
      return media ? {
        buffer: media.buffer, mimeType: media.mimeType, fileName: media.filename,
        kind: mediaKind(archived?.messageType ?? '', media.mimeType)
      } : undefined;
    }
  };
}

export interface AssistantReplyDeliveryInput {
  delivery: AssistantReplyDelivery;
  chatId: string;
  /** The chat the answered message is in, when the reply goes elsewhere (a task answered privately). */
  mediaChatId?: string | undefined;
  /** The message the assistant answers, and the one it quotes: their media may come from the transport. */
  answeredMessageId: string;
  quotedMessageId?: string | undefined;
  source?: AssistantReplyMediaSource | undefined;
  idempotencyKey: string;
}

/** Why a native reply could not be built; the text reply still goes out. */
export class AssistantReplyDeliveryError extends Error {
  constructor(readonly reason: 'unavailable' | 'not_found' | 'unsupported_media') {
    super(`The assistant's native reply could not be sent: ${reason}`);
    this.name = 'AssistantReplyDeliveryError';
  }
}

/** The plugin actions that send one native reply. Every send is an ordinary paced plugin action. */
export async function assistantReplyDeliveryActions(input: AssistantReplyDeliveryInput): Promise<PluginAction[]> {
  const { delivery, chatId, source, idempotencyKey } = input;
  const common = { chatId, requiredRemoteChatId: chatId, idempotencyKey };
  switch (delivery.kind) {
    case 'poll':
      return [{ type: 'message.sendPoll', chatId, question: delivery.question, options: delivery.options,
        allowMultipleAnswers: delivery.multipleAnswers }];
    case 'file':
      return [{ type: 'message.sendDocument', ...common, file: {
        filename: assistantReplyFileName(delivery),
        mimeType: ASSISTANT_REPLY_FILE_FORMATS[delivery.format].mimeType,
        buffer: Buffer.from(delivery.content, 'utf8')
      } }];
    case 'sticker': {
      const sticker = await favorite(source, delivery.favoriteId);
      return [{ type: 'message.sendSticker', ...common, file: { filename: 'sticker.webp', mimeType: 'image/webp', buffer: sticker.buffer } }];
    }
    case 'sticker_pack': {
      const stickers: StickerPackInput['stickers'] = [];
      for (const id of delivery.favoriteIds) {
        const sticker = await favorite(source, id);
        const conformed = await conformStickerForPack(sticker.buffer);
        const emojis = describeSticker(sticker.buffer).emojis;
        stickers.push({ file: { filename: `${id.slice(0, 16)}.webp`, mimeType: 'image/webp', buffer: conformed.buffer },
          ...(emojis.length ? { emojis } : {}) });
      }
      const packId = `assistant-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24)}`;
      return [{ type: 'message.sendStickerPack', chatId, requiredRemoteChatId: chatId, idempotencyKey,
        pack: { id: packId, name: delivery.name, stickers } }];
    }
    case 'make_sticker': {
      const media = await conversationMedia(input, delivery.messageId);
      if (media.kind !== 'image' && media.kind !== 'sticker') throw new AssistantReplyDeliveryError('unsupported_media');
      // A compliant JPEG or PNG would be returned unchanged, so anything but WebP is converted first.
      const webp = media.mimeType === 'image/webp' ? media.buffer : await sharp(media.buffer).rotate().webp({ quality: 90 }).toBuffer();
      const conformed = await conformStickerForPack(webp);
      return [{ type: 'message.sendSticker', ...common, file: { filename: 'sticker.webp', mimeType: 'image/webp', buffer: conformed.buffer } }];
    }
    case 'contact': {
      if (!input.source?.messageContacts) throw new AssistantReplyDeliveryError('unavailable');
      const found = await input.source.messageContacts({ chatId: input.mediaChatId ?? input.chatId, messageId: delivery.messageId });
      // A card sent on keeps its own name; a nameless one, or numbers from text, take the name the model gave.
      const contacts = found?.kind === 'contacts'
        ? found.contacts.slice(0, MAX_CONTACT_CARDS).map((contact) => ({ name: contact.name || delivery.name || '', phones: contact.phones }))
        : found?.kind === 'text' && delivery.name ? [{ name: delivery.name, phones: internationalPhoneNumbers(found.text) }] : [];
      if (!contacts.length || contacts.some((contact) => !contact.name || !contact.phones.length)) throw new AssistantReplyDeliveryError('not_found');
      return [{ type: 'message.sendContacts', ...common, contacts }];
    }
    case 'media': {
      const media = await conversationMedia(input, delivery.messageId);
      const file = { filename: media.fileName ?? defaultFileName(media), mimeType: media.mimeType, buffer: media.buffer };
      if (media.kind === 'sticker') return [{ type: 'message.sendSticker', ...common, file }];
      if (media.kind === 'document' || media.kind === 'other') return [{ type: 'message.sendDocument', ...common, file }];
      return [{ type: 'message.sendMedia', ...common, file, ...(delivery.caption ? { caption: delivery.caption } : {}) }];
    }
  }
}

/**
 * Phone numbers written with their country code (+… or 00…; a country code never starts with 0), at most five. A local number
 * could not name its account.
 */
export function internationalPhoneNumbers(text: string): string[] {
  const numbers: string[] = [];
  for (const match of text.matchAll(/(?<![\d+])(?:\+|00)[1-9][\d ().-]{5,22}\d(?!\d)/g)) {
    const written = match[0].replace(/^00/, '+').replace(/\s+/g, ' ').trim();
    const digits = written.replace(/\D/g, '');
    if (digits.length >= 7 && digits.length <= 15 && !numbers.some((number) => number.replace(/\D/g, '') === digits)) numbers.push(written);
    if (numbers.length === MAX_CONTACT_PHONES) break;
  }
  return numbers;
}

async function favorite(source: AssistantReplyMediaSource | undefined, id: string) {
  if (!source?.favoriteSticker) throw new AssistantReplyDeliveryError('unavailable');
  const sticker = await source.favoriteSticker(id).catch(() => undefined);
  if (!sticker) throw new AssistantReplyDeliveryError('not_found');
  return sticker;
}

async function conversationMedia(input: AssistantReplyDeliveryInput, messageId: string): Promise<AssistantReplyMediaFile> {
  if (!input.source) throw new AssistantReplyDeliveryError('unavailable');
  const live = messageId === input.answeredMessageId || messageId === input.quotedMessageId;
  const media = await input.source.messageMedia({ chatId: input.mediaChatId ?? input.chatId, messageId, live });
  if (!media) throw new AssistantReplyDeliveryError('not_found');
  return media;
}

function defaultFileName(media: AssistantReplyMediaFile): string {
  const extension = media.mimeType.split('/')[1]?.split(/[;+]/)[0]?.replace(/[^a-z0-9]/gi, '') || 'bin';
  return `${media.kind}.${extension}`;
}

export type AssistantReplyDeliveryTransport = Pick<import('../transport/transportTypes').TransportAdapter,
  'sendPoll' | 'sendMedia' | 'sendDocument' | 'sendStickerPack' | 'sendContacts'>;

/** A transport that can send the reply's text and its native message (what a queued assistant pass is given). */
export type AssistantReplySender = AssistantReplyDeliveryTransport & Pick<import('../transport/transportTypes').TransportAdapter, 'sendText'>;

/**
 * Sends a native reply's actions straight through the transport, as a queued task pass sends its text and chart.
 * Only the action kinds assistantReplyDeliveryActions builds are accepted.
 */
export async function sendAssistantReplyDelivery(transport: AssistantReplyDeliveryTransport, actions: readonly PluginAction[]): Promise<void> {
  for (const action of actions) {
    switch (action.type) {
      case 'message.sendPoll':
        await transport.sendPoll(action.chatId, action.question, action.options, {
          ...(action.allowMultipleAnswers !== undefined ? { allowMultipleAnswers: action.allowMultipleAnswers } : {})
        });
        break;
      case 'message.sendSticker':
        await transport.sendMedia(action.chatId, action.file, { sticker: true, ...sendOptions(action) });
        break;
      case 'message.sendStickerPack':
        if (!transport.sendStickerPack) throw new AssistantReplyDeliveryError('unavailable');
        await transport.sendStickerPack(action.chatId, action.pack, sendOptions(action));
        break;
      case 'message.sendDocument':
        await transport.sendDocument(action.chatId, action.file, sendOptions(action));
        break;
      case 'message.sendMedia':
        await transport.sendMedia(action.chatId, action.file, { ...sendOptions(action), ...(action.caption ? { caption: action.caption } : {}) });
        break;
      case 'message.sendContacts':
        if (!transport.sendContacts) throw new AssistantReplyDeliveryError('unavailable');
        await transport.sendContacts(action.chatId, action.contacts, sendOptions(action));
        break;
      default:
        throw new Error(`Unexpected assistant reply action ${action.type}`);
    }
  }
}

function sendOptions(action: { idempotencyKey?: string | undefined; requiredRemoteChatId?: string | undefined }) {
  return {
    ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
    ...(action.requiredRemoteChatId ? { requiredRemoteChatId: action.requiredRemoteChatId } : {})
  };
}
