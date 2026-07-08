import type { MessageActor } from '../identity/messageActor';
import type { PluginEphemeralStore } from '../pluginRuntime/runtime/pluginEphemeralStore';
import type { NormalizedMessage, TransportAdapter } from '../transport/transportTypes';
import type { AssistantConversationContext, AssistantConversationMessage } from './context';

const DEFAULT_THREAD_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_FETCH_LIMIT = 80;
const MAX_THREAD_TEXT_CHARACTERS = 1200;

export interface AssistantThreadRecord {
  scopeId: string;
  chatId: string;
  waMsgId: string;
  quotedMsgId?: string | undefined;
  role: 'user' | 'assistant';
  actorWid?: string | undefined;
  fromMe: boolean;
  timestamp: string;
  type: string;
  text: string;
  source: string;
}

export interface RememberAssistantThreadMessageInput {
  scopeId: string;
  message: NormalizedMessage;
  role: 'user' | 'assistant';
  actor?: MessageActor | undefined;
  text?: string | undefined;
  source: string;
  storeText?: boolean | undefined;
}

export interface ResolveAssistantQuoteThreadInput {
  scopeId: string;
  message: NormalizedMessage;
  actor: MessageActor;
  question: string;
  transport: TransportAdapter;
  store: AssistantThreadStore;
  maxDepth?: number | undefined;
  fetchLimit?: number | undefined;
}

export class AssistantThreadStore {
  constructor(
    private readonly store: PluginEphemeralStore,
    private readonly ttlSeconds = DEFAULT_THREAD_TTL_SECONDS
  ) {}

  async remember(input: RememberAssistantThreadMessageInput): Promise<void> {
    const record: AssistantThreadRecord = {
      scopeId: input.scopeId,
      chatId: input.message.chatId,
      waMsgId: input.message.id,
      ...(input.message.quotedMsgId ? { quotedMsgId: input.message.quotedMsgId } : {}),
      role: input.role,
      ...(input.actor?.wid ? { actorWid: input.actor.wid } : {}),
      fromMe: input.message.fromMe,
      timestamp: input.message.timestamp.toISOString(),
      type: input.message.type,
      text: input.storeText === false ? '' : truncateThreadText(input.text ?? messageText(input.message)),
      source: input.source
    };
    await this.store.set(recordKey(record.chatId, record.waMsgId), record, this.ttlSeconds);
  }

  async get(chatId: string, waMsgId: string): Promise<AssistantThreadRecord | undefined> {
    return this.store.get<AssistantThreadRecord>(recordKey(chatId, waMsgId));
  }
}

export async function resolveAssistantQuoteThread(
  input: ResolveAssistantQuoteThreadInput
): Promise<AssistantConversationContext | undefined> {
  if (!input.message.quotedMsgId) {
    return undefined;
  }

  const maxDepth = Math.max(0, Math.floor(input.maxDepth ?? DEFAULT_MAX_DEPTH));
  if (maxDepth === 0) {
    return undefined;
  }

  const transportChain = input.transport.getQuotedMessageChain
    ? await input.transport.getQuotedMessageChain(input.message, {
        maxDepth,
        fetchLimit: input.fetchLimit ?? DEFAULT_FETCH_LIMIT,
        syncIfMissing: true
      }).catch(() => [])
    : [];
  const transportById = new Map(transportChain.map((message) => [message.id, message]));

  const ancestors: AssistantConversationMessage[] = [];
  const seen = new Set<string>([input.message.id]);
  let nextId: string | undefined = input.message.quotedMsgId;
  let missingQuotedMessageId: string | undefined;
  for (let depth = 0; nextId && depth < maxDepth; depth += 1) {
    if (seen.has(nextId)) {
      missingQuotedMessageId = nextId;
      break;
    }
    seen.add(nextId);

    const stored = await input.store.get(input.message.chatId, nextId);
    const storedForScope = stored?.scopeId === input.scopeId ? stored : undefined;
    const transportMessage = transportById.get(nextId);
    const resolved = conversationMessageFromSources(transportMessage, storedForScope);
    if (!resolved) {
      missingQuotedMessageId = nextId;
      break;
    }

    ancestors.push(resolved);
    nextId = resolved.quotedMsgId;
  }

  const messages = [
    ...ancestors.reverse(),
    currentConversationMessage(input.message, input.actor, input.question)
  ];

  return {
    source: 'quote_thread',
    partial: Boolean(missingQuotedMessageId),
    messages,
    ...(missingQuotedMessageId ? { missingQuotedMessageId } : {})
  };
}

export async function rememberOutboundAssistantThreadMessage(input: {
  store: AssistantThreadStore;
  message: NormalizedMessage;
  source: string;
}): Promise<void> {
  if (!input.message.fromMe || !input.message.quotedMsgId) {
    return;
  }
  const quoted = await input.store.get(input.message.chatId, input.message.quotedMsgId);
  if (!quoted || quoted.role !== 'user') {
    return;
  }
  await input.store.remember({
    scopeId: quoted.scopeId,
    message: input.message,
    role: 'assistant',
    source: input.source,
    storeText: true
  });
}

function conversationMessageFromSources(
  transportMessage: NormalizedMessage | undefined,
  stored: AssistantThreadRecord | undefined
): AssistantConversationMessage | undefined {
  if (transportMessage) {
    const transportText = truncateThreadText(messageText(transportMessage));
    const storedText = stored?.text ? truncateThreadText(stored.text) : '';
    return {
      role: stored?.role ?? roleFromTransport(transportMessage),
      waMsgId: transportMessage.id,
      ...(transportMessage.quotedMsgId ? { quotedMsgId: transportMessage.quotedMsgId } : {}),
      chatId: transportMessage.chatId,
      ...(transportMessage.authorWid ? { authorWid: transportMessage.authorWid } : {}),
      fromMe: transportMessage.fromMe,
      timestamp: transportMessage.timestamp.toISOString(),
      type: transportMessage.type,
      text: transportText || storedText,
      source: transportText ? 'transport' : 'assistant_thread_store'
    };
  }

  if (!stored) {
    return undefined;
  }
  return {
    role: stored.role,
    waMsgId: stored.waMsgId,
    ...(stored.quotedMsgId ? { quotedMsgId: stored.quotedMsgId } : {}),
    chatId: stored.chatId,
    ...(stored.actorWid ? { authorWid: stored.actorWid } : {}),
    fromMe: stored.fromMe,
    timestamp: stored.timestamp,
    type: stored.type,
    text: truncateThreadText(stored.text),
    source: 'assistant_thread_store'
  };
}

function currentConversationMessage(
  message: NormalizedMessage,
  actor: MessageActor,
  question: string
): AssistantConversationMessage {
  return {
    role: 'user',
    waMsgId: message.id,
    ...(message.quotedMsgId ? { quotedMsgId: message.quotedMsgId } : {}),
    chatId: message.chatId,
    authorWid: actor.wid,
    fromMe: message.fromMe,
    timestamp: message.timestamp.toISOString(),
    type: message.type,
    text: truncateThreadText(question),
    source: 'current_message'
  };
}

function roleFromTransport(message: NormalizedMessage): AssistantConversationMessage['role'] {
  if (message.fromMe) {
    return 'assistant';
  }
  return message.authorWid || message.senderWid ? 'user' : 'other';
}

function messageText(message: NormalizedMessage): string {
  return (message.displayText ?? message.body ?? '').trim();
}

function truncateThreadText(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const characters = Array.from(normalized);
  return characters.length <= MAX_THREAD_TEXT_CHARACTERS
    ? normalized
    : `${characters.slice(0, Math.max(0, MAX_THREAD_TEXT_CHARACTERS - 3)).join('')}...`;
}

function recordKey(chatId: string, waMsgId: string): string {
  return `assistant-thread:${chatId}:${waMsgId}`;
}
