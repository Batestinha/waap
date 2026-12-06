import type { NormalizedMessage } from '../transport/transportTypes';
import {
  ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS,
  ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES
} from './config';
import type {
  AssistantAmbientConversationContext,
  AssistantConversationMessage,
  AssistantMessageOrigin,
  AssistantSendCause
} from './context';
import { ASSISTANT_AMBIENT_CONTENT_MAX_CHARACTERS, liveMessageContent, type AssistantMessageContent } from './messageContent';

const DEFAULT_MAX_RECORDS_PER_CHAT = ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES;
/** The bot's own recent posts get a separate small window so they never crowd out members. */
export const ASSISTANT_AMBIENT_OWN_MESSAGES_MAX = 6;
/** Own posts are reminders of what was sent; assistant.activity.recent reads more on demand. */
export const ASSISTANT_AMBIENT_OWN_MESSAGE_MAX_CHARACTERS = 400;

export interface AssistantAmbientMessageRecord {
  chatId: string;
  waMsgId: string;
  authorWid: string;
  senderWid: string;
  authorIdentityId?: string | undefined;
  authorDisplayName?: string | undefined;
  fromMe: boolean;
  timestamp: string;
  type: string;
  text: string;
  /** A poll, event, form, contacts or media the message shows, for messages that aren't only text. */
  content?: AssistantMessageContent | undefined;
  origin?: AssistantMessageOrigin | undefined;
  cause?: AssistantSendCause | undefined;
}

export interface ResolveAssistantAmbientConversationInput {
  scopeId: string;
  message: NormalizedMessage;
  maxMessages: number;
  maxMessageCharacters: number;
  now?: Date | undefined;
  supplementalRecords?: AssistantAmbientMessageRecord[] | undefined;
  /** This bot account's own recent posts in the chat. */
  ownRecords?: AssistantAmbientMessageRecord[] | undefined;
}

export class MemoryAssistantAmbientContextStore {
  private readonly recordsByChatId = new Map<string, AssistantAmbientMessageRecord[]>();

  constructor(private readonly maxRecordsPerChat = DEFAULT_MAX_RECORDS_PER_CHAT) {}

  remember(message: NormalizedMessage, authorIdentityId?: string | undefined): AssistantAmbientMessageRecord | undefined {
    if (!ambientMessageEligible(message)) {
      return undefined;
    }
    const record = ambientRecordFromMessage(message, authorIdentityId);
    const existing = this.recordsByChatId.get(record.chatId) ?? [];
    const deduped = existing.filter((candidate) => candidate.waMsgId !== record.waMsgId);
    const retained = [...deduped, record]
      .sort(compareAmbientRecords);
    this.recordsByChatId.set(record.chatId, retained.slice(-this.maxRecordsPerChat));
    return record;
  }

  resolve(input: ResolveAssistantAmbientConversationInput): AssistantAmbientConversationContext | undefined {
    const maxMessages = boundedInteger(input.maxMessages, 0, ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES);
    if (maxMessages <= 0) {
      return undefined;
    }
    const maxMessageCharacters = boundedInteger(
      input.maxMessageCharacters,
      1,
      ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS
    );
    const now = input.now ?? input.message.timestamp;
    const memberRecords = this.latestRecords({
      chatId: input.message.chatId,
      excludedMessageId: input.message.id,
      maxMessages,
      supplementalRecords: input.supplementalRecords ?? []
    }).filter((record) => !record.fromMe);
    const maxOwnMessages = Math.min(ASSISTANT_AMBIENT_OWN_MESSAGES_MAX, maxMessages);
    const ownRecords = latestOwnRecords(input.ownRecords ?? [], input.message.chatId, input.message.id, maxOwnMessages);
    const records = [...memberRecords, ...ownRecords].sort(compareAmbientRecords);
    if (records.length === 0) {
      return undefined;
    }
    return {
      source: input.message.context === 'private' ? 'count_bounded_private_messages' : 'count_bounded_group_messages',
      relevancePolicy: 'candidate_only',
      window: {
        maxMessages,
        returnedMessages: records.length,
        ...(input.ownRecords ? { maxOwnMessages, returnedOwnMessages: ownRecords.length } : {}),
        referenceTimestamp: now.toISOString()
      },
      messages: records.map((record) => ambientConversationMessage(record, maxMessageCharacters, now))
    };
  }

  latestRecords(input: {
    chatId: string;
    excludedMessageId?: string | undefined;
    maxMessages: number;
    supplementalRecords?: AssistantAmbientMessageRecord[] | undefined;
  }): AssistantAmbientMessageRecord[] {
    const recordsByMessageId = new Map<string, AssistantAmbientMessageRecord>();
    for (const record of [
      ...(this.recordsByChatId.get(input.chatId) ?? []),
      ...(input.supplementalRecords ?? []).filter((candidate) => candidate.chatId === input.chatId)
    ]) {
      const existing = recordsByMessageId.get(record.waMsgId);
      recordsByMessageId.set(record.waMsgId, existing ? mergeAmbientRecords(existing, record) : record);
    }
    const records = [...recordsByMessageId.values()]
      .filter((record) => record.waMsgId !== input.excludedMessageId)
      .sort(compareAmbientRecords);
    return records.slice(-input.maxMessages);
  }
}

function ambientMessageEligible(message: NormalizedMessage): boolean {
  return message.context === 'group' &&
    !message.fromMe &&
    !messageText(message).startsWith('/') &&
    (messageText(message).length > 0 || Boolean(message.payload || message.nativeContent || message.hasMedia));
}

function ambientRecordFromMessage(
  message: NormalizedMessage,
  authorIdentityId?: string | undefined
): AssistantAmbientMessageRecord {
  return {
    chatId: message.chatId,
    waMsgId: message.id,
    authorWid: message.authorWid,
    senderWid: message.senderWid,
    ...(authorIdentityId?.trim() ? { authorIdentityId: authorIdentityId.trim() } : {}),
    ...(message.senderDisplayName ? { authorDisplayName: message.senderDisplayName } : {}),
    fromMe: message.fromMe,
    timestamp: message.timestamp.toISOString(),
    type: message.type,
    text: truncateAmbientText(messageText(message), ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS),
    ...withContent(liveMessageContent(message, ASSISTANT_AMBIENT_CONTENT_MAX_CHARACTERS))
  };
}

function latestOwnRecords(
  records: readonly AssistantAmbientMessageRecord[],
  chatId: string,
  excludedMessageId: string,
  maxMessages: number
): AssistantAmbientMessageRecord[] {
  if (maxMessages <= 0) {
    return [];
  }
  const byMessageId = new Map<string, AssistantAmbientMessageRecord>();
  for (const record of records) {
    if (record.fromMe && record.chatId === chatId && record.waMsgId !== excludedMessageId && record.text.trim()) {
      byMessageId.set(record.waMsgId, record);
    }
  }
  return [...byMessageId.values()].sort(compareAmbientRecords).slice(-maxMessages);
}

function ambientConversationMessage(
  record: AssistantAmbientMessageRecord,
  maxMessageCharacters: number,
  referenceTime: Date
): AssistantConversationMessage {
  return {
    role: record.fromMe ? 'assistant' : 'other',
    waMsgId: record.waMsgId,
    chatId: record.chatId,
    authorWid: record.authorWid,
    ...(record.authorIdentityId ? { authorIdentityId: record.authorIdentityId } : {}),
    ...(record.authorDisplayName ? { authorDisplayName: record.authorDisplayName } : {}),
    fromMe: record.fromMe,
    timestamp: record.timestamp,
    ageMinutes: messageAgeMinutes(record.timestamp, referenceTime),
    type: record.type,
    text: truncateAmbientText(record.text, record.fromMe
      ? Math.min(maxMessageCharacters, ASSISTANT_AMBIENT_OWN_MESSAGE_MAX_CHARACTERS)
      : maxMessageCharacters),
    source: 'ambient_context_store',
    ...(record.content ? { content: record.content } : {}),
    ...(record.origin ? { origin: record.origin } : {}),
    ...(record.cause ? { cause: record.cause } : {})
  };
}

function mergeAmbientRecords(
  existing: AssistantAmbientMessageRecord,
  incoming: AssistantAmbientMessageRecord
): AssistantAmbientMessageRecord {
  return {
    ...existing,
    ...incoming,
    authorDisplayName: incoming.authorDisplayName ?? existing.authorDisplayName,
    authorIdentityId: incoming.authorIdentityId ?? existing.authorIdentityId
  };
}

function compareAmbientRecords(left: AssistantAmbientMessageRecord, right: AssistantAmbientMessageRecord): number {
  return new Date(left.timestamp).getTime() - new Date(right.timestamp).getTime() ||
    left.waMsgId.localeCompare(right.waMsgId);
}

function messageText(message: NormalizedMessage): string {
  return message.body.replace(/\s+/g, ' ').trim();
}

function truncateAmbientText(text: string, maxCharacters: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const characters = Array.from(normalized);
  return characters.length <= maxCharacters
    ? normalized
    : `${characters.slice(0, Math.max(0, maxCharacters - 3)).join('')}...`;
}

function messageAgeMinutes(timestamp: string, referenceTime: Date): number {
  const ageMs = referenceTime.getTime() - new Date(timestamp).getTime();
  return Math.max(0, Math.floor(ageMs / 60_000));
}

function boundedInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function withContent(content: AssistantMessageContent | undefined): { content?: AssistantMessageContent } {
  return content ? { content } : {};
}
