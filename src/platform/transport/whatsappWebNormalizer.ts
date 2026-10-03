import { createHash } from 'node:crypto';
import {
  firstJid,
  isSerializedWhatsAppMessageId,
  jidString,
  normalizeWhatsAppMessageId,
  serializedMessageId,
  serializeWhatsAppMessageKey
} from './messageIds';
import {
  parseNormalizedMessagePayload,
  type ChatContext,
  type NormalizedLocation,
  type NormalizedMessage,
  type NormalizedMessageLink,
  type NormalizedMessageMediaMetadata,
  type NormalizedMessagePayload
} from './transportTypes';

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
  pollSelectableOptionsCount?: number;
  pollType?: string;
  pollEndTime?: number;
  pollAllowAddOption?: boolean;
  pollHideParticipantName?: boolean;
  allowMultipleAnswers?: boolean;
  selectedButtonId?: string;
  selectedRowId?: string;
  selectedId?: string;
  selectedDisplayText?: string;
  selectedIndex?: number;
  eventName?: string;
  eventDescription?: string;
  eventStartTime?: number;
  eventEndTime?: number;
  eventLocation?: unknown;
  eventJoinLink?: string;
  isEventCanceled?: boolean;
  isEventCaneled?: boolean;
  eventExtraGuestsAllowed?: boolean;
  eventReminderOffsetSeconds?: number;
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
    url?: string;
    accuracyMeters?: number;
    speedMetersPerSecond?: number;
    headingDegrees?: number;
    live?: boolean;
    sequenceNumber?: number;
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
    pollSelectableOptionsCount?: number;
    pollType?: string;
    pollEndTime?: number;
    pollAllowAddOption?: boolean;
    pollHideParticipantName?: boolean;
    allowMultipleAnswers?: boolean;
    reactionText?: string;
    targetMessageId?: string;
    parentMsgKey?: { _serialized?: string; id?: string };
    eventName?: string;
    eventDescription?: string;
    eventStartTime?: number;
    eventEndTime?: number;
    eventLocation?: unknown;
    eventJoinLink?: string;
    isEventCanceled?: boolean;
    isEventCaneled?: boolean;
    eventExtraGuestsAllowed?: boolean;
    eventReminderOffsetSeconds?: number;
    selectedButtonId?: string;
    selectedRowId?: string;
    selectedId?: string;
    selectedDisplayText?: string;
    selectedIndex?: number;
    isSelfContact?: boolean;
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
  const rawBody = raw.body ?? '';
  const isForwarded = raw.isForwarded ?? raw._data?.isForwarded ?? forwardedFromScore(raw.forwardingScore ?? raw._data?.forwardingScore);
  const mediaMimeType = raw.mimetype ?? raw._data?.mimetype;
  const type = raw.type ?? 'unknown';
  const media = mediaMetadata(raw, mediaMimeType);
  const history = messageHistoryMetadata(raw);
  const payload = messagePayload(raw, type);
  const body = payload?.kind === 'contacts'
    ? payload.contacts.flatMap((contact) => contact.displayName ? [contact.displayName] : []).join(', ')
    : rawBody;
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
  type: string
): NormalizedMessagePayload | undefined {
  const normalizedType = type.toLowerCase();
  if (normalizedType === 'location') {
    const location = locationPayload(raw);
    return location
      ? parseNormalizedMessagePayload({ version: 1, kind: 'location', location })
      : undefined;
  }
  if (normalizedType === 'vcard' || normalizedType === 'multi_vcard') {
    return parseNormalizedMessagePayload({ version: 1, kind: 'contacts', contacts: contactPayload(raw) });
  }
  if (normalizedType === 'poll_creation') {
    const poll = pollPayload(raw);
    return poll ? parseNormalizedMessagePayload({ version: 1, kind: 'poll', poll }) : undefined;
  }
  if (normalizedType === 'scheduled_event_creation' || normalizedType === 'event_creation') {
    const event = scheduledEventPayload(raw);
    return event ? parseNormalizedMessagePayload({ version: 1, kind: 'event', event }) : undefined;
  }
  const response = interactiveResponsePayload(raw, normalizedType);
  return response
    ? parseNormalizedMessagePayload({ version: 1, kind: 'interactive_response', response })
    : undefined;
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

function locationPayload(
  raw: RawMessageLike
): (NormalizedLocation & { live: boolean; sequenceNumber?: number | undefined }) | undefined {
  const latitude = coordinate(raw.location?.latitude ?? raw._data?.latitude ?? raw._data?.lat ?? raw._data?.degreesLatitude, -90, 90);
  const longitude = coordinate(raw.location?.longitude ?? raw._data?.longitude ?? raw._data?.lng ?? raw._data?.degreesLongitude, -180, 180);
  const url = safeHttpUrl(raw.location?.url);
  const name = cleanDisplayName(raw.location?.name ?? raw._data?.loc);
  const address = cleanDisplayName(raw.location?.address);
  const description = cleanDisplayName(raw.location?.description);
  const accuracyMeters = nonNegativeNumber(raw.location?.accuracyMeters);
  const speedMetersPerSecond = nonNegativeNumber(raw.location?.speedMetersPerSecond);
  const heading = headingDegrees(raw.location?.headingDegrees);
  const sequenceNumber = nonNegativeInteger(raw.location?.sequenceNumber);
  if (latitude === undefined && longitude === undefined && !name && !address && !description && !url &&
    accuracyMeters === undefined && speedMetersPerSecond === undefined && heading === undefined) {
    return undefined;
  }
  return {
    ...(latitude !== undefined ? { latitude } : {}),
    ...(longitude !== undefined ? { longitude } : {}),
    ...(name ? { name } : {}),
    ...(address ? { address } : {}),
    ...(description ? { description } : {}),
    ...(url ? { url } : {}),
    ...(accuracyMeters !== undefined ? { accuracyMeters } : {}),
    ...(speedMetersPerSecond !== undefined ? { speedMetersPerSecond } : {}),
    ...(heading !== undefined ? { headingDegrees: heading } : {}),
    live: raw.location?.live === true,
    ...(sequenceNumber !== undefined ? { sequenceNumber } : {})
  };
}

function contactPayload(raw: RawMessageLike): Array<{
  displayName?: string | undefined;
  phones: string[];
  vcard?: string | undefined;
  selfContact: boolean;
}> {
  const cards = raw.vCards && raw.vCards.length > 0 ? raw.vCards : raw.body ? [raw.body] : [];
  return cards.map((card) => {
    const displayName = vcardField(card, 'FN') ?? vcardField(card, 'N');
    return {
      ...(displayName ? { displayName } : {}),
      phones: vcardFields(card, 'TEL'),
      ...(card.trim() ? { vcard: card.trim() } : {}),
      selfContact: raw._data?.isSelfContact === true
    };
  });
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

function pollPayload(raw: RawMessageLike): Extract<NormalizedMessagePayload, { kind: 'poll' }>['poll'] | undefined {
  const question = cleanDisplayName(raw.pollName ?? raw._data?.pollName);
  if (!question) {
    return undefined;
  }
  const rawOptions = raw.pollOptions ?? raw._data?.pollOptions ?? [];
  const endsAt = timestampToIso(raw.pollEndTime ?? raw._data?.pollEndTime);
  const pollType = cleanDisplayName(raw.pollType ?? raw._data?.pollType)?.toLowerCase();
  return {
    question,
    options: rawOptions.flatMap((option, index) => {
      const name = pollOptionName(option);
      return name ? [{ id: hashMessageBody(name), name, ordinal: index + 1 }] : [];
    }),
    selectableOptionsCount: pollSelectableOptionsCount(raw),
    ...(endsAt ? { endsAt } : {}),
    ...(pollType ? { pollType } : {}),
    allowAddOption: raw.pollAllowAddOption ?? raw._data?.pollAllowAddOption ?? false,
    hideParticipantName: raw.pollHideParticipantName ?? raw._data?.pollHideParticipantName ?? false
  };
}

function scheduledEventPayload(raw: RawMessageLike): Extract<NormalizedMessagePayload, { kind: 'event' }>['event'] | undefined {
  const title = cleanDisplayName(raw.eventName ?? raw._data?.eventName);
  if (!title) {
    return undefined;
  }
  const location = normalizedEventLocation(raw.eventLocation ?? raw._data?.eventLocation);
  const joinLink = safeHttpUrl(raw.eventJoinLink ?? raw._data?.eventJoinLink);
  const description = cleanDisplayName(raw.eventDescription ?? raw._data?.eventDescription);
  const startsAt = timestampToIso(raw.eventStartTime ?? raw._data?.eventStartTime);
  const endsAt = timestampToIso(raw.eventEndTime ?? raw._data?.eventEndTime);
  const reminderOffsetSeconds = nonNegativeInteger(raw.eventReminderOffsetSeconds ?? raw._data?.eventReminderOffsetSeconds);
  return {
    title,
    ...(description ? { description } : {}),
    ...(startsAt ? { startsAt } : {}),
    ...(endsAt ? { endsAt } : {}),
    ...(location ? { location } : {}),
    ...(joinLink ? { joinLink } : {}),
    cancelled: raw.isEventCanceled ?? raw.isEventCaneled ?? raw._data?.isEventCanceled ?? raw._data?.isEventCaneled ?? false,
    extraGuestsAllowed: raw.eventExtraGuestsAllowed ?? raw._data?.eventExtraGuestsAllowed ?? false,
    ...(reminderOffsetSeconds !== undefined ? { reminderOffsetSeconds } : {})
  };
}

function interactiveResponsePayload(
  raw: RawMessageLike,
  normalizedType: string
): Extract<NormalizedMessagePayload, { kind: 'interactive_response' }>['response'] | undefined {
  if (normalizedType === 'buttons_response' || raw.selectedButtonId || raw._data?.selectedButtonId) {
    const selectedId = cleanDisplayName(raw.selectedButtonId ?? raw._data?.selectedButtonId);
    const selectedLabel = cleanDisplayName(raw.selectedDisplayText ?? raw._data?.selectedDisplayText ?? raw.body);
    return {
      controlType: 'button',
      ...(selectedId ? { selectedId } : {}),
      ...(selectedLabel ? { selectedLabel } : {})
    };
  }
  if (normalizedType === 'list_response' || raw.selectedRowId || raw._data?.selectedRowId) {
    const selectedId = cleanDisplayName(raw.selectedRowId ?? raw._data?.selectedRowId);
    const selectedLabel = cleanDisplayName(raw.selectedDisplayText ?? raw._data?.selectedDisplayText ?? raw.body);
    return {
      controlType: 'list',
      ...(selectedId ? { selectedId } : {}),
      ...(selectedLabel ? { selectedLabel } : {})
    };
  }
  if (normalizedType === 'template_button_reply') {
    const selectedId = cleanDisplayName(raw.selectedId ?? raw._data?.selectedId);
    const selectedLabel = cleanDisplayName(raw.selectedDisplayText ?? raw._data?.selectedDisplayText ?? raw.body);
    const selectedIndex = nonNegativeInteger(raw.selectedIndex ?? raw._data?.selectedIndex);
    return {
      controlType: 'template',
      ...(selectedId ? { selectedId } : {}),
      ...(selectedLabel ? { selectedLabel } : {}),
      ...(selectedIndex !== undefined ? { selectedIndex } : {})
    };
  }
  return undefined;
}

function normalizedEventLocation(value: unknown): NormalizedLocation | undefined {
  if (typeof value === 'string') {
    const name = cleanDisplayName(value);
    return name ? { name } : undefined;
  }
  const location = objectValue(value);
  if (!location) {
    return undefined;
  }
  const latitude = coordinate(location.latitude ?? location.degreesLatitude ?? location.lat, -90, 90);
  const longitude = coordinate(location.longitude ?? location.degreesLongitude ?? location.lng, -180, 180);
  const name = cleanDisplayName(location.name);
  const address = cleanDisplayName(location.address);
  const description = cleanDisplayName(location.description ?? location.comment);
  const url = safeHttpUrl(location.url);
  if (latitude === undefined && longitude === undefined && !name && !address && !description && !url) {
    return undefined;
  }
  return {
    ...(latitude !== undefined ? { latitude } : {}),
    ...(longitude !== undefined ? { longitude } : {}),
    ...(name ? { name } : {}),
    ...(address ? { address } : {}),
    ...(description ? { description } : {}),
    ...(url ? { url } : {})
  };
}

function pollSelectableOptionsCount(raw: RawMessageLike): number {
  const explicit = nonNegativeInteger(raw.pollSelectableOptionsCount ?? raw._data?.pollSelectableOptionsCount);
  if (explicit !== undefined) {
    return explicit;
  }
  return raw.allowMultipleAnswers === true || raw._data?.allowMultipleAnswers === true ? 0 : 1;
}

function pollOptionName(option: unknown): string | undefined {
  if (typeof option === 'string') {
    return cleanDisplayName(option);
  }
  const object = objectValue(option);
  return object ? stringValue(object.name) ?? stringValue(object.text) ?? stringValue(object.optionName) : undefined;
}

function vcardField(card: string, field: string): string | undefined {
  return vcardFields(card, field)[0];
}

function vcardFields(card: string, field: string): string[] {
  const unfolded = card.replace(/\r?\n[ \t]/g, '');
  return [...new Set(unfolded.split(/\r?\n/).flatMap((entry) => {
    const separator = entry.indexOf(':');
    if (separator < 0 || entry.slice(0, separator).split(';', 1)[0]?.toUpperCase() !== field.toUpperCase()) {
      return [];
    }
    const value = cleanDisplayName(entry.slice(separator + 1).replace(/\n/g, ' '));
    return value ? [value] : [];
  }))];
}

function timestampToIso(value: unknown): string | undefined {
  if (!finitePositive(value)) return undefined;
  const numeric = Number(value);
  return new Date(numeric > 100_000_000_000 ? numeric : numeric * 1000).toISOString();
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

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function coordinate(value: unknown, minimum: number, maximum: number): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= minimum && number <= maximum ? number : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && Number.isInteger(number) && number >= 0 ? number : undefined;
}

function headingDegrees(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 && number <= 360 ? number : undefined;
}

function safeHttpUrl(value: unknown): string | undefined {
  const candidate = cleanDisplayName(value);
  if (!candidate) {
    return undefined;
  }
  try {
    const url = new URL(candidate);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
