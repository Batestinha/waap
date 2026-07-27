import { createHash } from 'node:crypto';
import {
  firstJid,
  isSerializedWhatsAppMessageId,
  jidString,
  normalizeWhatsAppMessageId,
  serializedMessageId,
  serializeWhatsAppMessageKey
} from './messageIds';
import type { ChatContext, JsonValue, NormalizedMessage, NormalizedMessageLink, NormalizedMessageMediaMetadata } from './transportTypes';

type RawMessageLike = {
  id?: {
    _serialized?: string;
    id?: string;
    fromMe?: boolean;
    remote?: unknown;
    participant?: unknown;
  };
  from?: unknown;
  to?: unknown;
  author?: unknown;
  fromMe?: boolean;
  timestamp?: number;
  type?: string;
  body?: string;
  hasMedia?: boolean;
  isForwarded?: boolean;
  forwardingScore?: number;
  filename?: string;
  mimetype?: string;
  duration?: number;
  vCards?: string[];
  pollName?: string;
  pollOptions?: unknown[];
  isMdHistoryMsg?: boolean;
  groupHistoryBundleMessageKey?: unknown;
  groupHistoryBundleMetadata?: unknown;
  groupHistoryIndividualMessageInfo?: unknown;
  location?: {
    latitude?: number;
    longitude?: number;
    description?: string;
    name?: string;
    address?: string;
  };
  mentionedIds?: unknown[];
  _data?: {
    quotedStanzaID?: string;
    quotedMsgId?: string;
    quotedParticipant?: unknown;
    quotedRemoteJid?: unknown;
    quotedChatId?: unknown;
    quotedAuthor?: unknown;
    quotedSender?: unknown;
    quotedFromMe?: boolean;
    notifyName?: string;
    isForwarded?: boolean;
    forwardingScore?: number;
    mimetype?: string;
    filename?: string;
    caption?: string;
    size?: number;
    fileSize?: number;
    width?: number;
    height?: number;
    seconds?: number;
    duration?: number;
    lat?: number;
    lng?: number;
    latitude?: number;
    longitude?: number;
    degreesLatitude?: number;
    degreesLongitude?: number;
    loc?: string;
    pollName?: string;
    pollOptions?: unknown[];
    reactionText?: string;
    targetMessageId?: string;
    parentMsgKey?: { _serialized?: string; id?: string };
    eventName?: string;
    eventStartTime?: number;
    eventEndTime?: number;
    eventLocation?: string;
    isMdHistoryMsg?: boolean;
    groupHistoryBundleMessageKey?: unknown;
    groupHistoryBundleMetadata?: unknown;
    groupHistoryIndividualMessageInfo?: unknown;
  };
};

export interface NormalizeWhatsappWebMessageOptions {
  currentBotWid?: string | undefined;
}

export function hashMessageBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

export function inferChatContext(chatId: string): ChatContext {
  return chatId.endsWith('@g.us') ? 'group' : 'private';
}

export function normalizeWhatsappWebMessage(
  raw: RawMessageLike,
  options: NormalizeWhatsappWebMessageOptions = {}
): NormalizedMessage {
  const fromWid = jidString(raw.from);
  const toWid = jidString(raw.to);
  const rawAuthorWid = jidString(raw.author);
  const chatId = raw.fromMe ? toWid ?? fromWid ?? '' : fromWid ?? toWid ?? '';
  const authorWid = rawAuthorWid ?? (raw.fromMe ? options.currentBotWid ?? fromWid ?? toWid : fromWid) ?? '';
  const id = normalizeMessageKey({
    raw,
    chatId,
    authorWid,
    fallback: `${chatId}:${raw.timestamp ?? Date.now()}`
  });
  const timestampSeconds = raw.timestamp ?? Math.floor(Date.now() / 1000);
  const body = raw.body ?? '';
  const isForwarded = raw.isForwarded ?? raw._data?.isForwarded ?? forwardedFromScore(raw.forwardingScore ?? raw._data?.forwardingScore);
  const mediaMimeType = raw.mimetype ?? raw._data?.mimetype;
  const type = raw.type ?? 'unknown';
  const media = mediaMetadata(raw, mediaMimeType);
  const history = messageHistoryMetadata(raw);
  const payload = messagePayload(raw, type, body, media, history, chatId, options.currentBotWid);
  const quotedMessageId = normalizeQuotedMessageKey(raw, chatId, options.currentBotWid);
  const reaction = type.toLowerCase() === 'reaction'
    ? normalizeReaction(raw, body, chatId, options.currentBotWid)
    : undefined;

  return {
    id,
    chatId,
    authorWid,
    senderWid: authorWid,
    senderDisplayName: cleanDisplayName(raw._data?.notifyName),
    fromMe: Boolean(raw.fromMe),
    timestamp: new Date(timestampSeconds * 1000),
    type,
    body,
    ...(payload ? { payload } : {}),
    hasMedia: Boolean(raw.hasMedia),
    ...(media ? { media } : {}),
    links: extractMessageLinks(body),
    ...(isForwarded !== undefined ? { isForwarded } : {}),
    ...(history.isHistoryMessage ? { isHistoryMessage: true } : {}),
    ...(history.historyBundleMessageId ? { historyBundleMessageId: history.historyBundleMessageId } : {}),
    ...(history.historyBundleSenderWid ? { historyBundleSenderWid: history.historyBundleSenderWid } : {}),
    ...(history.isEditedAfterReceivedAsHistory !== undefined ? { isEditedAfterReceivedAsHistory: history.isEditedAfterReceivedAsHistory } : {}),
    ...(mediaMimeType ? { mediaMimeType } : {}),
    ...(quotedMessageId ? { replyTo: { messageId: quotedMessageId } } : {}),
    mentions: normalizeMentions(body, raw.mentionedIds),
    ...(reaction ? { reaction } : {}),
    context: inferChatContext(chatId),
    transportProviderId: 'web',
    decodeStatus: 'decoded',
    raw
  };
}

export function extractMessageLinks(body: string): NormalizedMessageLink[] {
  const matches = body.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi);
  return [...matches].flatMap((match) => {
    const raw = trimTrailingUrlPunctuation(match[0] ?? '');
    if (!raw) {
      return [];
    }
    const candidate = raw.toLowerCase().startsWith('www.') ? `https://${raw}` : raw;
    try {
      const url = new URL(candidate);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return [];
      }
      return [{
        raw,
        url: url.toString(),
        hostname: url.hostname.toLowerCase()
      }];
    } catch {
      return [];
    }
  });
}

function trimTrailingUrlPunctuation(value: string): string {
  return value.replace(/[),.;!?]+$/g, '');
}

function forwardedFromScore(score: number | undefined): boolean | undefined {
  return typeof score === 'number' ? score > 0 : undefined;
}

function normalizeMentions(body: string, mentionedIds: unknown[] | undefined): NormalizedMessage['mentions'] {
  if (!Array.isArray(mentionedIds)) {
    return [];
  }
  const wids = [...new Set(mentionedIds.flatMap((value) => {
    const wid = jidString(value);
    return wid ? [wid] : [];
  }))];
  return wids.flatMap((wid) => mentionOccurrences(body, wid))
    .sort((left, right) => (left.start ?? Number.MAX_SAFE_INTEGER) - (right.start ?? Number.MAX_SAFE_INTEGER));
}

function mentionOccurrences(body: string, wid: string): NormalizedMessage['mentions'] {
  const local = wid.split('@', 1)[0]?.split(':', 1)[0]?.trim() ?? '';
  const token = local ? `@${local}` : '';
  if (!token) {
    return [{ wid, token: '' }];
  }
  const mentions: NormalizedMessage['mentions'] = [];
  let offset = 0;
  while (offset <= body.length) {
    const start = body.indexOf(token, offset);
    if (start < 0) {
      break;
    }
    mentions.push({
      wid,
      token,
      start: Array.from(body.slice(0, start)).length,
      length: Array.from(token).length
    });
    offset = start + token.length;
  }
  return mentions.length > 0 ? mentions : [{ wid, token }];
}

function normalizeMessageKey(input: {
  raw: RawMessageLike;
  chatId: string;
  authorWid: string;
  fallback: string;
}): string {
  return normalizeWhatsAppMessageId({
    id: input.raw.id,
    fromMe: Boolean(input.raw.fromMe),
    remoteChatId: input.chatId,
    participantWid: input.authorWid,
    fallback: input.fallback
  }) ?? input.fallback;
}

function normalizeQuotedMessageKey(
  raw: RawMessageLike,
  chatId: string,
  currentBotWid: string | undefined
): string | undefined {
  const existing = serializedMessageId(raw._data?.parentMsgKey) ??
    raw._data?.quotedMsgId ??
    raw._data?.quotedStanzaID;
  if (!existing) {
    return undefined;
  }
  if (isSerializedWhatsAppMessageId(existing)) {
    return existing;
  }

  const quotedParticipant = firstJid([
    raw._data?.quotedParticipant,
    raw._data?.quotedAuthor,
    raw._data?.quotedSender
  ]);
  const quotedRemoteChatId = firstJid([
    raw._data?.quotedRemoteJid,
    raw._data?.quotedChatId
  ]) ?? chatId;
  const quotedFromMe = raw._data?.quotedFromMe ?? (
    Boolean(currentBotWid && quotedParticipant === currentBotWid)
  );
  return serializeWhatsAppMessageKey({
    fromMe: quotedFromMe,
    remoteChatId: quotedRemoteChatId,
    stanzaId: existing,
    ...(quotedParticipant ? { participantWid: quotedParticipant } : {})
  }) ?? existing;
}

function mediaMetadata(raw: RawMessageLike, mimeType: string | undefined): NormalizedMessageMediaMetadata | undefined {
  if (!raw.hasMedia && !mimeType) {
    return undefined;
  }
  const media: NormalizedMessageMediaMetadata = {
    ...(raw.filename || raw._data?.filename ? { filename: raw.filename ?? raw._data?.filename } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(finitePositive(raw._data?.size ?? raw._data?.fileSize) ? { sizeBytes: Number(raw._data?.size ?? raw._data?.fileSize) } : {}),
    ...(finitePositive(raw._data?.width) ? { width: Number(raw._data?.width) } : {}),
    ...(finitePositive(raw._data?.height) ? { height: Number(raw._data?.height) } : {}),
    ...(finitePositive(raw.duration ?? raw._data?.duration ?? raw._data?.seconds)
      ? { durationSeconds: Number(raw.duration ?? raw._data?.duration ?? raw._data?.seconds) }
      : {})
  };
  return Object.keys(media).length > 0 ? media : undefined;
}

function messagePayload(
  raw: RawMessageLike,
  type: string,
  body: string,
  media: NormalizedMessageMediaMetadata | undefined,
  history: MessageHistoryMetadata,
  chatId: string,
  currentBotWid: string | undefined
): JsonValue | undefined {
  const normalizedType = type.toLowerCase();
  if (normalizedType === 'chat' && !media && !historyPayload(history)) {
    return undefined;
  }

  const base: Record<string, unknown> = { kind: normalizedType };
  const normalizedHistory = historyPayload(history);
  if (normalizedHistory) {
    base.history = normalizedHistory;
  }
  if (media) {
    base.media = media;
    const caption = cleanDisplayName(raw._data?.caption) ?? cleanDisplayName(body);
    if (caption) base.caption = caption;
  }

  if (normalizedType === 'location') {
    base.location = locationPayload(raw);
  } else if (normalizedType === 'vcard' || normalizedType === 'multi_vcard') {
    base.contacts = contactPayload(raw, body);
  } else if (normalizedType === 'reaction') {
    base.reaction = reactionPayload(raw, body, chatId, currentBotWid);
  } else if (normalizedType === 'poll_creation') {
    base.poll = pollPayload(raw);
  } else if (normalizedType === 'scheduled_event_creation') {
    base.scheduledEvent = scheduledEventPayload(raw);
  } else if (!media && body.trim()) {
    base.text = body.trim();
  }

  return pruneJsonValue(base);
}

type MessageHistoryMetadata = {
  isHistoryMessage?: boolean | undefined;
  historyBundleMessageId?: string | undefined;
  historyBundleSenderWid?: string | undefined;
  isEditedAfterReceivedAsHistory?: boolean | undefined;
};

function messageHistoryMetadata(raw: RawMessageLike): MessageHistoryMetadata {
  const individualInfo = objectValue(raw.groupHistoryIndividualMessageInfo) ??
    objectValue(raw._data?.groupHistoryIndividualMessageInfo);
  const bundleMessageKey = raw.groupHistoryBundleMessageKey ??
    raw._data?.groupHistoryBundleMessageKey ??
    individualInfo?.bundleMessageKey;
  const bundleSender = individualInfo?.bundleSender;
  const editedAfterReceived = individualInfo?.isEditedAfterReceivedAsHistory;
  return {
    ...(raw.isMdHistoryMsg === true || raw._data?.isMdHistoryMsg === true ? { isHistoryMessage: true } : {}),
    ...(serializedMessageId(bundleMessageKey) ? { historyBundleMessageId: serializedMessageId(bundleMessageKey) } : {}),
    ...(jidString(bundleSender) ? { historyBundleSenderWid: jidString(bundleSender) } : {}),
    ...(typeof editedAfterReceived === 'boolean' ? { isEditedAfterReceivedAsHistory: editedAfterReceived } : {})
  };
}

function historyPayload(history: MessageHistoryMetadata): Record<string, unknown> | undefined {
  if (!history.isHistoryMessage && !history.historyBundleMessageId && !history.historyBundleSenderWid && history.isEditedAfterReceivedAsHistory === undefined) {
    return undefined;
  }
  return {
    source: 'whatsapp-native-history',
    ...(history.isHistoryMessage ? { imported: true } : {}),
    ...(history.historyBundleMessageId ? { bundleMessageId: history.historyBundleMessageId } : {}),
    ...(history.historyBundleSenderWid ? { bundleSenderWid: history.historyBundleSenderWid } : {}),
    ...(history.isEditedAfterReceivedAsHistory !== undefined ? { editedAfterReceived: history.isEditedAfterReceivedAsHistory } : {})
  };
}

function locationPayload(raw: RawMessageLike): Record<string, unknown> {
  return {
    latitude: raw.location?.latitude ?? raw._data?.latitude ?? raw._data?.lat ?? raw._data?.degreesLatitude,
    longitude: raw.location?.longitude ?? raw._data?.longitude ?? raw._data?.lng ?? raw._data?.degreesLongitude,
    name: raw.location?.name ?? raw._data?.loc,
    address: raw.location?.address,
    description: raw.location?.description
  };
}

function contactPayload(raw: RawMessageLike, body: string): Array<Record<string, unknown>> {
  const cards = raw.vCards && raw.vCards.length > 0 ? raw.vCards : body ? [body] : [];
  return cards.map((card) => ({
    displayName: vcardField(card, 'FN') ?? vcardField(card, 'N'),
    phone: vcardField(card, 'TEL'),
    rawLength: card.length
  }));
}

function reactionPayload(
  raw: RawMessageLike,
  body: string,
  chatId: string,
  currentBotWid: string | undefined
): Record<string, unknown> {
  const targetParticipant = firstJid([
    raw._data?.quotedParticipant,
    raw._data?.quotedAuthor,
    raw._data?.quotedSender
  ]);
  const targetRemoteChatId = firstJid([
    raw._data?.quotedRemoteJid,
    raw._data?.quotedChatId
  ]) ?? chatId;
  const targetFromMe = raw._data?.quotedFromMe ?? (
    Boolean(currentBotWid && targetParticipant === currentBotWid)
  );
  const targetMessageId = normalizeWhatsAppMessageId({
    id: raw._data?.parentMsgKey ?? raw._data?.targetMessageId ?? raw._data?.quotedMsgId ?? raw._data?.quotedStanzaID,
    fromMe: targetFromMe,
    remoteChatId: targetRemoteChatId,
    ...(targetParticipant ? { participantWid: targetParticipant } : {})
  });
  return {
    emoji: raw._data?.reactionText ?? body.trim(),
    ...(targetMessageId ? { targetMessageId } : {})
  };
}

function normalizeReaction(
  raw: RawMessageLike,
  body: string,
  chatId: string,
  currentBotWid: string | undefined
): NonNullable<NormalizedMessage['reaction']> | undefined {
  const payload = reactionPayload(raw, body, chatId, currentBotWid);
  const targetMessageId = stringValue(payload.targetMessageId);
  if (!targetMessageId) {
    return undefined;
  }
  const emoji = stringValue(payload.emoji) ?? '';
  return {
    targetMessageId,
    emoji,
    removed: emoji === ''
  };
}

function pollPayload(raw: RawMessageLike): Record<string, unknown> {
  const rawOptions = raw.pollOptions ?? raw._data?.pollOptions ?? [];
  return {
    question: raw.pollName ?? raw._data?.pollName,
    options: rawOptions.map((option, index) => pollOptionPayload(option, index))
  };
}

function scheduledEventPayload(raw: RawMessageLike): Record<string, unknown> {
  return {
    title: raw._data?.eventName,
    startsAt: timestampToIso(raw._data?.eventStartTime),
    endsAt: timestampToIso(raw._data?.eventEndTime),
    location: raw._data?.eventLocation
  };
}

function pollOptionPayload(option: unknown, index: number): Record<string, unknown> {
  const object = objectValue(option);
  if (!object) {
    return { number: index + 1, name: String(option ?? '') };
  }
  return {
    number: index + 1,
    id: stringValue(object.id) ?? stringValue(object.localId),
    name: stringValue(object.name) ?? stringValue(object.text) ?? stringValue(object.optionName)
  };
}

function vcardField(card: string, field: string): string | undefined {
  const line = card.split(/\r?\n/).find((entry) => entry.toUpperCase().startsWith(`${field}:`) || entry.toUpperCase().startsWith(`${field};`));
  if (!line) return undefined;
  const [, value = ''] = line.split(/:(.*)/s);
  return cleanDisplayName(value.replace(/\n/g, ' '));
}

function timestampToIso(value: unknown): string | undefined {
  if (!finitePositive(value)) return undefined;
  return new Date(Number(value) * 1000).toISOString();
}

function pruneJsonValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    return value.map(pruneJsonValue).filter((entry): entry is JsonValue => entry !== undefined);
  }
  if (!value || typeof value !== 'object' || value instanceof Buffer) return undefined;
  const result: Record<string, JsonValue> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const pruned = pruneJsonValue(child);
    if (pruned !== undefined) result[key] = pruned;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function finitePositive(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
