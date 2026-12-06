import type { NormalizedMessage } from '../transport/transportTypes';
import type { BotSendOrigin, BotSendOriginStore } from '../delivery/sendOrigin';
import type { ChatArchiveListMessagesInput, ChatArchiveSearchResult } from '../chatArchive/chatArchiveService';
import type { AssistantQuotedMessageContext, AssistantSendCause } from './context';
import { archivedMessageContent, assistantMessageContent, type AssistantMessageContent } from './messageContent';

export const ASSISTANT_ACTIVITY_RECENT_TOOL = 'assistant.activity.recent';
export const ASSISTANT_QUOTED_MESSAGE_MAX_CHARACTERS = 1000;
export const ASSISTANT_ACTIVITY_TEXT_MAX_CHARACTERS = 300;
export const ASSISTANT_SEND_CAUSE_TEXT_MAX_CHARACTERS = 200;

/** A message this bot account sent, as its chat history keeps it. */
export interface AssistantOwnMessage {
  waMsgId: string;
  chatId: string;
  timestamp: Date;
  type: string;
  text: string;
  hasMedia: boolean;
  origin?: BotSendOrigin | undefined;
  cause?: AssistantSendCause | undefined;
}

/** A message queued for a chat that has not been delivered. */
export interface AssistantUndeliveredMessage {
  chatId: string;
  queuedAt: Date;
  status: 'waiting' | 'retrying' | 'failed';
  attempts: number;
  kind: 'text' | 'poll' | 'event' | 'media';
  text: string;
  origin?: BotSendOrigin | undefined;
  /** Raw delivery error. Only platform administrators see it. */
  lastError?: string | undefined;
}

export interface AssistantUndeliveredMessageQuery {
  chatId: string;
  since: Date;
  limit: number;
}

/**
 * What this bot account itself did in one chat. Message text comes from the
 * chat history, so its retention and hidden-message rules still apply.
 */
export interface AssistantSelfActivityReader {
  /** The message a requester replied to, or undefined when it is not known. */
  quotedMessage(input: {
    message: NormalizedMessage;
    quotesBot: boolean;
    maxCharacters?: number | undefined;
    now?: Date | undefined;
    /** Whether another member's ordinary message may be quoted as a cause. */
    includeMemberText?: boolean | undefined;
  }): Promise<AssistantQuotedMessageContext | undefined>;
  /** This account's own messages in one chat, oldest first. */
  ownMessages(input: {
    chatId: string;
    limit: number;
    textOnly?: boolean | undefined;
    since?: Date | undefined;
    until?: Date | undefined;
    /** Resolve why each message was sent. */
    causes?: { includeMemberText: boolean } | undefined;
  }): Promise<AssistantOwnMessage[]>;
  /** Messages queued for one chat that are waiting, retrying or failed, newest first. */
  undeliveredMessages(input: AssistantUndeliveredMessageQuery): Promise<AssistantUndeliveredMessage[]>;
}

export interface AssistantSelfActivityReaderDeps {
  archive: {
    listMessages(input: ChatArchiveListMessagesInput): Promise<ChatArchiveSearchResult[]>;
    findMessageByStanzaId(input: {
      chatId: string;
      messageId: string;
      includeCommunityRootGroups?: boolean | undefined;
      now?: Date | undefined;
    }): Promise<ChatArchiveSearchResult | null>;
  };
  origins: BotSendOriginStore;
  undelivered?: ((input: AssistantUndeliveredMessageQuery) => Promise<AssistantUndeliveredMessage[]>) | undefined;
  onError?: ((error: unknown, operation: string) => void) | undefined;
}

export function createAssistantSelfActivityReader(deps: AssistantSelfActivityReaderDeps): AssistantSelfActivityReader {
  const originsFor = async (messageIds: string[]): Promise<Map<string, BotSendOrigin>> => {
    try {
      return await deps.origins.lookup(messageIds);
    } catch (error) {
      deps.onError?.(error, 'origins');
      return new Map();
    }
  };
  const causeOf = async (chatId: string, origin: BotSendOrigin | undefined, includeMemberText: boolean) =>
    sendCause(deps, chatId, origin, includeMemberText);

  return {
    async quotedMessage(input) {
      const reply = input.message.replyTo;
      const quotedId = reply?.messageId?.trim();
      if (!reply || !quotedId) {
        return undefined;
      }
      const maxCharacters = Math.max(1, Math.min(
        input.maxCharacters ?? ASSISTANT_QUOTED_MESSAGE_MAX_CHARACTERS,
        ASSISTANT_QUOTED_MESSAGE_MAX_CHARACTERS
      ));
      const now = input.now ?? input.message.timestamp;
      const archived = await archivedMessage(deps, input.message.chatId, quotedId);
      if (archived) {
        const origin = archived.fromMe ? (await originsFor([archived.waMsgId])).get(archived.waMsgId) : undefined;
        const cause = await causeOf(input.message.chatId, origin, Boolean(input.includeMemberText));
        return {
          waMsgId: archived.waMsgId,
          fromMe: archived.fromMe,
          ...(!archived.fromMe && archived.authorIdentity?.displayName
            ? { authorDisplayName: archived.authorIdentity.displayName }
            : {}),
          timestamp: archived.timestamp.toISOString(),
          ageMinutes: ageMinutes(archived.timestamp, now),
          type: archived.messageType,
          text: truncateActivityText(archived.bodyText, maxCharacters),
          hasMedia: archived.hasMedia,
          ...withContent(archivedMessageContent(archived)),
          ...(origin ? { origin: { kind: origin.kind, ...(origin.pluginId ? { pluginId: origin.pluginId } : {}) } } : {}),
          ...(cause ? { cause } : {}),
          source: 'chat_archive'
        };
      }
      const snapshot = reply.snapshot;
      if (!snapshot || (!snapshot.body.trim() && !snapshot.hasMedia)) {
        return undefined;
      }
      const origin = input.quotesBot ? (await originsFor([quotedId])).get(quotedId) : undefined;
      const cause = await causeOf(input.message.chatId, origin, Boolean(input.includeMemberText));
      return {
        waMsgId: quotedId,
        fromMe: input.quotesBot,
        type: snapshot.type,
        text: truncateActivityText(snapshot.body, maxCharacters),
        hasMedia: snapshot.hasMedia,
        ...withContent(assistantMessageContent({ type: snapshot.type, hasMedia: snapshot.hasMedia, media: snapshot.media })),
        ...(origin ? { origin: { kind: origin.kind, ...(origin.pluginId ? { pluginId: origin.pluginId } : {}) } } : {}),
        ...(cause ? { cause } : {}),
        source: 'quoted_snapshot'
      };
    },

    async ownMessages(input) {
      const limit = Math.max(0, Math.floor(input.limit));
      if (limit === 0) {
        return [];
      }
      const rows = await deps.archive.listMessages({
        chatId: input.chatId,
        fromMe: true,
        ...(input.textOnly ? { hasText: true } : {}),
        includeCommunityRootGroups: true,
        ...(input.since ? { since: input.since } : {}),
        ...(input.until ? { until: input.until } : {}),
        limit,
        order: 'desc'
      });
      const origins = await originsFor(rows.map((row) => row.waMsgId));
      const own: AssistantOwnMessage[] = [];
      for (const row of rows.filter((candidate) => candidate.fromMe).reverse()) {
        const origin = origins.get(row.waMsgId);
        const cause = input.causes ? await causeOf(row.chatId, origin, input.causes.includeMemberText) : undefined;
        own.push({
          waMsgId: row.waMsgId,
          chatId: row.chatId,
          timestamp: row.timestamp,
          type: row.messageType,
          text: row.bodyText,
          hasMedia: row.hasMedia,
          ...(origin ? { origin } : {}),
          ...(cause ? { cause } : {})
        });
      }
      return own;
    },

    async undeliveredMessages(input) {
      if (!deps.undelivered || input.limit <= 0) {
        return [];
      }
      return deps.undelivered(input);
    }
  };
}

async function archivedMessage(
  deps: AssistantSelfActivityReaderDeps,
  chatId: string,
  messageId: string
): Promise<ChatArchiveSearchResult | undefined> {
  try {
    return await deps.archive.findMessageByStanzaId({ chatId, messageId, includeCommunityRootGroups: true }) ?? undefined;
  } catch (error) {
    deps.onError?.(error, 'quoted-message');
    return undefined;
  }
}

async function sendCause(
  deps: AssistantSelfActivityReaderDeps,
  chatId: string,
  origin: BotSendOrigin | undefined,
  includeMemberText: boolean
): Promise<AssistantSendCause | undefined> {
  if (origin?.scheduled) {
    return { kind: 'scheduled' };
  }
  if (!origin?.triggerMessageId) {
    return undefined;
  }
  // Same chat only: a member's private request never appears in a group's context.
  const trigger = await archivedMessage(deps, chatId, origin.triggerMessageId);
  if (!trigger) {
    return { kind: 'message', inThisChat: false };
  }
  const text = trigger.bodyText.trim();
  const command = text.startsWith('/');
  return {
    kind: 'message',
    inThisChat: true,
    fromMe: trigger.fromMe,
    command,
    ...(!trigger.fromMe && trigger.authorIdentity?.displayName ? { authorDisplayName: trigger.authorIdentity.displayName } : {}),
    timestamp: trigger.timestamp.toISOString(),
    type: trigger.messageType,
    // Commands are addressed to the bot; other members' words follow the member-text rule.
    ...(text && (command || trigger.fromMe || includeMemberText)
      ? { text: truncateActivityText(text, ASSISTANT_SEND_CAUSE_TEXT_MAX_CHARACTERS) }
      : {})
  };
}

export function truncateActivityText(text: string, maxCharacters: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const characters = Array.from(normalized);
  return characters.length <= maxCharacters
    ? normalized
    : `${characters.slice(0, Math.max(0, maxCharacters - 3)).join('')}...`;
}

function ageMinutes(timestamp: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - timestamp.getTime()) / 60_000));
}

function withContent(content: AssistantMessageContent | undefined): { content?: AssistantMessageContent } {
  return content ? { content } : {};
}
