import { createHash } from 'node:crypto';
import type { ChatContext, NormalizedMessage, NormalizedMessageLink } from './transportTypes';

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
  isForwarded?: boolean;
  forwardingScore?: number;
  mimetype?: string;
  mentionedIds?: string[];
  _data?: {
    quotedStanzaID?: string;
    quotedMsgId?: string;
    notifyName?: string;
    isForwarded?: boolean;
    forwardingScore?: number;
    mimetype?: string;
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
  const body = raw.body ?? '';
  const isForwarded = raw.isForwarded ?? raw._data?.isForwarded ?? forwardedFromScore(raw.forwardingScore ?? raw._data?.forwardingScore);
  const mediaMimeType = raw.mimetype ?? raw._data?.mimetype;

  return {
    id,
    chatId,
    authorWid,
    senderWid: authorWid,
    senderDisplayName: cleanDisplayName(raw._data?.notifyName),
    fromMe: Boolean(raw.fromMe),
    timestamp: new Date(timestampSeconds * 1000),
    type: raw.type ?? 'unknown',
    body,
    hasMedia: Boolean(raw.hasMedia),
    links: extractMessageLinks(body),
    ...(isForwarded !== undefined ? { isForwarded } : {}),
    ...(mediaMimeType ? { mediaMimeType } : {}),
    quotedMsgId: raw._data?.quotedStanzaID ?? raw._data?.quotedMsgId,
    mentionedWids: raw.mentionedIds ?? [],
    context: inferChatContext(chatId),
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

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
