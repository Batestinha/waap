import type { NormalizedMessage } from '../transport/transportTypes';
import {
  ASSISTANT_AMBIENT_CONTEXT_MAX_LOOKBACK_MINUTES,
  ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS,
  ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES
} from './config';
import type {
  AssistantAmbientConversationContext,
  AssistantConversationMessage
} from './context';

const DEFAULT_MAX_RECORDS_PER_CHAT = 200;

export interface AssistantAmbientMessageRecord {
  chatId: string;
  waMsgId: string;
  authorWid: string;
  senderWid: string;
  fromMe: boolean;
  timestamp: string;
  type: string;
  text: string;
}

export interface ResolveAssistantAmbientConversationInput {
  scopeId: string;
  message: NormalizedMessage;
  maxMessages: number;
  lookbackMinutes: number;
  maxMessageCharacters: number;
  now?: Date | undefined;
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
      .filter((candidate) => withinRetentionWindow(candidate, record.timestamp))
      .sort(compareAmbientRecords);
    this.recordsByChatId.set(record.chatId, retained.slice(-this.maxRecordsPerChat));
    return record;
  }

  resolve(input: ResolveAssistantAmbientConversationInput): AssistantAmbientConversationContext | undefined {
    const maxMessages = boundedInteger(input.maxMessages, 0, ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGES);
    if (maxMessages <= 0) {
      return undefined;
    }
    const lookbackMinutes = boundedInteger(
      input.lookbackMinutes,
      1,
      ASSISTANT_AMBIENT_CONTEXT_MAX_LOOKBACK_MINUTES
    );
    const maxMessageCharacters = boundedInteger(
      input.maxMessageCharacters,
      1,
      ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS
    );
    const now = input.now ?? input.message.timestamp;
    const records = this.recentRecords({
      chatId: input.message.chatId,
      excludedMessageId: input.message.id,
      now,
      lookbackMinutes,
      maxMessages
    });
    if (records.length === 0) {
      return undefined;
    }
    return {
      source: 'recent_group_messages',
      relevancePolicy: 'candidate_only',
      window: {
        maxMessages,
        lookbackMinutes
      },
      messages: records.map((record) => ambientConversationMessage(record, maxMessageCharacters))
    };
  }

  recentRecords(input: {
    chatId: string;
    excludedMessageId?: string | undefined;
    now: Date;
    lookbackMinutes: number;
    maxMessages: number;
  }): AssistantAmbientMessageRecord[] {
    const cutoff = input.now.getTime() - input.lookbackMinutes * 60 * 1000;
    const records = (this.recordsByChatId.get(input.chatId) ?? [])
      .filter((record) => record.waMsgId !== input.excludedMessageId)
      .filter((record) => {
        const timestamp = new Date(record.timestamp).getTime();
        return timestamp >= cutoff && timestamp <= input.now.getTime();
      })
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
    fromMe: message.fromMe,
    timestamp: message.timestamp.toISOString(),
    type: message.type,
    text: truncateAmbientText(messageText(message), ASSISTANT_AMBIENT_CONTEXT_MAX_MESSAGE_CHARACTERS)
  };
}

function ambientConversationMessage(
  record: AssistantAmbientMessageRecord,
  maxMessageCharacters: number
): AssistantConversationMessage {
  return {
    role: 'other',
    waMsgId: record.waMsgId,
    chatId: record.chatId,
    authorWid: record.authorWid,
    fromMe: record.fromMe,
    timestamp: record.timestamp,
    type: record.type,
    text: truncateAmbientText(record.text, maxMessageCharacters),
    source: 'ambient_context_store'
  };
}

function withinRetentionWindow(record: AssistantAmbientMessageRecord, now: string): boolean {
  return new Date(record.timestamp).getTime() >=
    new Date(now).getTime() - ASSISTANT_AMBIENT_CONTEXT_MAX_LOOKBACK_MINUTES * 60 * 1000;
}

function compareAmbientRecords(left: AssistantAmbientMessageRecord, right: AssistantAmbientMessageRecord): number {
  return new Date(left.timestamp).getTime() - new Date(right.timestamp).getTime() ||
    left.waMsgId.localeCompare(right.waMsgId);
}

function messageText(message: NormalizedMessage): string {
  return (message.displayText ?? message.body ?? '').replace(/\s+/g, ' ').trim();
}

function truncateAmbientText(text: string, maxCharacters: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const characters = Array.from(normalized);
  return characters.length <= maxCharacters
    ? normalized
    : `${characters.slice(0, Math.max(0, maxCharacters - 3)).join('')}...`;
}

function boundedInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}
