import type { NormalizedMessage } from '../transport/transportTypes';
import {
  ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS,
  ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES
} from './config';
import type {
  AssistantAmbientConversationContext,
  AssistantConversationMessage
} from './context';

const DEFAULT_MAX_RECORDS_PER_CHAT = ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES;

export interface AssistantAmbientMessageRecord {
  chatId: string;
  waMsgId: string;
  authorWid: string;
  senderWid: string;
  authorDisplayName?: string | undefined;
  authorAliases?: string[] | undefined;
  fromMe: boolean;
  timestamp: string;
  type: string;
  text: string;
}

export interface ResolveAssistantAmbientConversationInput {
  scopeId: string;
  message: NormalizedMessage;
  maxMessages: number;
  maxMessageCharacters: number;
  now?: Date | undefined;
  supplementalRecords?: AssistantAmbientMessageRecord[] | undefined;
}

export class MemoryAssistantAmbientContextStore {
  private readonly recordsByChatId = new Map<string, AssistantAmbientMessageRecord[]>();

  constructor(private readonly maxRecordsPerChat = DEFAULT_MAX_RECORDS_PER_CHAT) {}

  remember(message: NormalizedMessage): AssistantAmbientMessageRecord | undefined {
    if (!ambientMessageEligible(message)) {
      return undefined;
    }
    const record = ambientRecordFromMessage(message);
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
    const records = this.latestRecords({
      chatId: input.message.chatId,
      excludedMessageId: input.message.id,
      maxMessages,
      supplementalRecords: input.supplementalRecords ?? []
    });
    if (records.length === 0) {
      return undefined;
    }
    return {
      source: 'count_bounded_group_messages',
      relevancePolicy: 'candidate_only',
      window: {
        maxMessages,
        returnedMessages: records.length,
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
    messageText(message).length > 0;
}

function ambientRecordFromMessage(message: NormalizedMessage): AssistantAmbientMessageRecord {
  return {
    chatId: message.chatId,
    waMsgId: message.id,
    authorWid: message.authorWid,
    senderWid: message.senderWid,
    ...(message.senderDisplayName ? { authorDisplayName: message.senderDisplayName } : {}),
    authorAliases: uniqueStrings([message.authorWid, message.senderWid]),
    fromMe: message.fromMe,
    timestamp: message.timestamp.toISOString(),
    type: message.type,
    text: truncateAmbientText(messageText(message), ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS)
  };
}

function ambientConversationMessage(
  record: AssistantAmbientMessageRecord,
  maxMessageCharacters: number,
  referenceTime: Date
): AssistantConversationMessage {
  return {
    role: 'other',
    waMsgId: record.waMsgId,
    chatId: record.chatId,
    authorWid: record.authorWid,
    ...(record.authorDisplayName ? { authorDisplayName: record.authorDisplayName } : {}),
    ...(record.authorAliases?.length ? { authorAliases: record.authorAliases } : {}),
    fromMe: record.fromMe,
    timestamp: record.timestamp,
    ageMinutes: messageAgeMinutes(record.timestamp, referenceTime),
    type: record.type,
    text: truncateAmbientText(record.text, maxMessageCharacters),
    source: 'ambient_context_store'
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
    authorAliases: uniqueStrings([
      ...(existing.authorAliases ?? []),
      ...(incoming.authorAliases ?? []),
      existing.authorWid,
      existing.senderWid,
      incoming.authorWid,
      incoming.senderWid
    ])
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

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function boundedInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}
