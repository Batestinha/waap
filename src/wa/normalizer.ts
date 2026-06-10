import { createHash } from 'node:crypto';
import type { ChatContext, NormalizedMessage } from './transportTypes';

type RawMessageLike = {
  id?: { _serialized?: string; id?: string };
  from?: string;
  to?: string;
  author?: string;
  fromMe?: boolean;
  timestamp?: number;
  type?: string;
  body?: string;
  hasMedia?: boolean;
  mentionedIds?: string[];
  _data?: {
    quotedStanzaID?: string;
    quotedMsgId?: string;
    notifyName?: string;
  };
};

export interface NormalizeWhatsAppMessageOptions {
  currentBotWid?: string | undefined;
}

export function hashMessageBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

export function inferChatContext(chatId: string): ChatContext {
  return chatId.endsWith('@g.us') ? 'group' : 'private';
}

export function normalizeWhatsAppMessage(
  raw: RawMessageLike,
  options: NormalizeWhatsAppMessageOptions = {}
): NormalizedMessage {
  const chatId = raw.fromMe ? raw.to ?? raw.from ?? '' : raw.from ?? raw.to ?? '';
  const authorWid = raw.author ?? (raw.fromMe ? options.currentBotWid ?? raw.from ?? raw.to : raw.from) ?? '';
  const id = raw.id?._serialized ?? raw.id?.id ?? `${chatId}:${raw.timestamp ?? Date.now()}`;
  const timestampSeconds = raw.timestamp ?? Math.floor(Date.now() / 1000);

  return {
    id,
    chatId,
    authorWid,
    senderWid: authorWid,
    senderDisplayName: cleanDisplayName(raw._data?.notifyName),
    fromMe: Boolean(raw.fromMe),
    timestamp: new Date(timestampSeconds * 1000),
    type: raw.type ?? 'unknown',
    body: raw.body ?? '',
    hasMedia: Boolean(raw.hasMedia),
    quotedMsgId: raw._data?.quotedStanzaID ?? raw._data?.quotedMsgId,
    mentionedWids: raw.mentionedIds ?? [],
    context: inferChatContext(chatId),
    raw
  };
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
