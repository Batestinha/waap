import type { PrismaClient } from '@prisma/client';
import type { MessageActor } from '../identity/messageActor';
import { prisma } from '../db/prisma';
import { resolveWhatsAppAccountId, resolveRuntimeBindingId } from '../tenancy/accountTenant';
import type { NormalizedMessage } from '../transport/transportTypes';
import {
  matchesWhatsAppMessageIdLookup,
  whatsAppMessageIdLookup,
  type WhatsAppMessageIdLookup
} from '../transport/messageIds';
import type { AssistantChatSurface, AssistantInvocationKind } from './audit';
import type { AssistantConversationContext, AssistantConversationMessage } from './context';

const DEFAULT_THREAD_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_MAX_DEPTH = 40;
const MAX_THREAD_TEXT_CHARACTERS = 1200;
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;

export interface AssistantThreadRecord {
  id: string;
  threadId: string;
  parentId?: string | undefined;
  scopeId: string;
  chatId: string;
  waMsgId: string;
  replyToMessageId?: string | undefined;
  role: 'user' | 'assistant';
  actorWid?: string | undefined;
  fromMe: boolean;
  timestamp: string;
  type: string;
  text: string;
  source: string;
  expiresAt: string;
}

export interface RememberAssistantThreadMessageInput {
  scopeId: string;
  message: NormalizedMessage;
  role: 'user' | 'assistant';
  actor?: MessageActor | undefined;
  text?: string | undefined;
  source: string;
  invocation?: AssistantInvocationKind | undefined;
  chatSurface?: AssistantChatSurface | undefined;
  storeText?: boolean | undefined;
}

export interface ResolveAssistantQuoteThreadInput {
  scopeId: string;
  message: NormalizedMessage;
  actor: MessageActor;
  question: string;
  store: AssistantThreadStore;
  maxDepth?: number | undefined;
}

export interface AssistantThreadBranch {
  messages: AssistantThreadRecord[];
  partial: boolean;
  missingQuotedMessageId?: string | undefined;
}

export interface AssistantThreadStore {
  remember(input: RememberAssistantThreadMessageInput): Promise<AssistantThreadRecord | undefined>;
  get(chatId: string, waMsgId: string): Promise<AssistantThreadRecord | undefined>;
  branchFrom(messageId: string, options?: { maxDepth?: number | undefined }): Promise<AssistantThreadBranch>;
  deleteExpired?(now?: Date): Promise<number>;
}

export class MemoryAssistantThreadStore implements AssistantThreadStore {
  private readonly recordsById = new Map<string, AssistantThreadRecord>();
  private sequence = 0;

  constructor(private readonly ttlSeconds = DEFAULT_THREAD_TTL_SECONDS) {}

  async remember(input: RememberAssistantThreadMessageInput): Promise<AssistantThreadRecord | undefined> {
    await this.deleteExpired(input.message.timestamp);
    const existing = await this.get(input.message.chatId, input.message.id);
    if (existing) {
      return existing;
    }

    const parent = await parentRecordForRemember(this, input);
    if (input.role === 'assistant' && !parent) {
      return undefined;
    }

    const id = `assistant-thread-message-${++this.sequence}`;
    const threadId = parent?.threadId ?? `assistant-thread-${this.sequence}`;
    const recordExpiresAt = expiresAt(input.message.timestamp, this.ttlSeconds);
    const record: AssistantThreadRecord = {
      id,
      threadId,
      ...(parent ? { parentId: parent.id } : {}),
      scopeId: parent?.scopeId ?? input.scopeId,
      chatId: input.message.chatId,
      waMsgId: input.message.id,
      ...(input.message.replyTo ? { replyToMessageId: input.message.replyTo.messageId } : {}),
      role: input.role,
      ...(input.actor?.wid ? { actorWid: input.actor.wid } : input.message.authorWid ? { actorWid: input.message.authorWid } : {}),
      fromMe: input.message.fromMe,
      timestamp: input.message.timestamp.toISOString(),
      type: input.message.type,
      text: input.storeText === false ? '' : truncateThreadText(input.text ?? messageText(input.message)),
      source: input.source,
      expiresAt: recordExpiresAt.toISOString()
    };
    this.recordsById.set(record.id, record);
    return record;
  }

  async get(chatId: string, waMsgId: string): Promise<AssistantThreadRecord | undefined> {
    await this.deleteExpired();
    const lookup = whatsAppMessageIdLookup(waMsgId);
    for (const record of this.recordsById.values()) {
      if (record.chatId === chatId && matchesWhatsAppMessageIdLookup(record.waMsgId, lookup)) {
        return record;
      }
    }
    return undefined;
  }

  async branchFrom(messageId: string, options: { maxDepth?: number | undefined } = {}): Promise<AssistantThreadBranch> {
    await this.deleteExpired();
    const maxDepth = normalizedMaxDepth(options.maxDepth);
    const messages: AssistantThreadRecord[] = [];
    const seen = new Set<string>();
    let current = this.recordsById.get(messageId);
    let missingQuotedMessageId: string | undefined;

    for (let depth = 0; current && depth < maxDepth; depth += 1) {
      if (seen.has(current.id)) {
        missingQuotedMessageId = current.waMsgId;
        break;
      }
      seen.add(current.id);
      messages.push(current);
      if (!current.parentId) {
        break;
      }
      const parent = this.recordsById.get(current.parentId);
      if (!parent) {
        missingQuotedMessageId = current.replyToMessageId ?? current.parentId;
        break;
      }
      current = parent;
    }

    if (current && !seen.has(current.id) && messages.length >= maxDepth) {
      missingQuotedMessageId = current.waMsgId;
    }

    return {
      messages: messages.reverse(),
      partial: Boolean(missingQuotedMessageId),
      ...(missingQuotedMessageId ? { missingQuotedMessageId } : {})
    };
  }

  async deleteExpired(now: Date = new Date()): Promise<number> {
    let deleted = 0;
    for (const [id, record] of [...this.recordsById]) {
      if (new Date(record.expiresAt).getTime() <= now.getTime()) {
        this.recordsById.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }
}

type AssistantThreadRow = {
  id: string;
  runtimeBindingId: string;
  scopeId: string;
  chatSurface: string;
  starterInvocation: string;
  rootMessageId: string | null;
  createdByWid: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastActivityAt: Date;
  expiresAt: Date;
};

type AssistantThreadMessageRow = {
  id: string;
  runtimeBindingId: string;
  threadId: string;
  parentId: string | null;
  scopeId: string;
  role: string;
  providerMessageId: string;
  quotedProviderMessageId: string | null;
  chatId: string;
  actorWid: string | null;
  fromMe: boolean;
  messageType: string;
  text: string;
  source: string;
  runId: string | null;
  messageTimestamp: Date;
  createdAt: Date;
  expiresAt: Date;
};

type PrismaDelegate = {
  create(input: unknown): Promise<unknown>;
  update(input: unknown): Promise<unknown>;
  findFirst(input: unknown): Promise<unknown>;
  findMany(input: unknown): Promise<unknown>;
  deleteMany(input: unknown): Promise<{ count: number }>;
};

type AssistantThreadModels = {
  assistantThread: PrismaDelegate;
  assistantThreadMessage: PrismaDelegate;
  $transaction<T>(input: (tx: AssistantThreadModels) => Promise<T>): Promise<T>;
};

export class PrismaAssistantThreadStore implements AssistantThreadStore {
  private readonly fallbackWhatsAppAccountId: string;
  private readonly runtimeBindingId: string;
  private nextCleanupAt = 0;

  constructor(
    private readonly db: PrismaClient = prisma,
    whatsAppAccountId?: string | undefined,
    runtimeBindingId?: string | undefined,
    private readonly ttlSeconds = DEFAULT_THREAD_TTL_SECONDS
  ) {
    this.fallbackWhatsAppAccountId = resolveWhatsAppAccountId(whatsAppAccountId);
    this.runtimeBindingId = resolveRuntimeBindingId(runtimeBindingId, this.fallbackWhatsAppAccountId) || this.fallbackWhatsAppAccountId;
  }

  async remember(input: RememberAssistantThreadMessageInput): Promise<AssistantThreadRecord | undefined> {
    await this.deleteExpiredIfDue(input.message.timestamp);
    const existing = await this.get(input.message.chatId, input.message.id);
    if (existing) {
      return existing;
    }

    const parent = await parentRecordForRemember(this, input);
    if (input.role === 'assistant' && !parent) {
      return undefined;
    }

    try {
      return await this.models().$transaction(async (tx) => {
        if (parent) {
          const message = await tx.assistantThreadMessage.create({
            data: this.messageCreateData(input, parent.threadId, parent.id, parent.scopeId)
          }) as AssistantThreadMessageRow;
          await tx.assistantThread.update({
            where: { id: parent.threadId },
            data: {
              lastActivityAt: input.message.timestamp,
              expiresAt: expiresAt(input.message.timestamp, this.ttlSeconds)
            }
          });
          return this.recordFromRow(message);
        }

        const parsedSource = assistantSourceParts(input.source, input.invocation, input.chatSurface);
        const thread = await tx.assistantThread.create({
          data: {
            runtimeBindingId: this.runtimeBindingId,
            scopeId: input.scopeId,
            chatSurface: parsedSource.chatSurface,
            starterInvocation: parsedSource.invocation,
            createdByWid: input.actor?.wid ?? input.message.authorWid ?? null,
            lastActivityAt: input.message.timestamp,
            expiresAt: expiresAt(input.message.timestamp, this.ttlSeconds)
          }
        }) as AssistantThreadRow;
        const message = await tx.assistantThreadMessage.create({
          data: this.messageCreateData(input, thread.id, undefined, input.scopeId)
        }) as AssistantThreadMessageRow;
        await tx.assistantThread.update({
          where: { id: thread.id },
          data: { rootMessageId: message.id }
        });
        return this.recordFromRow(message);
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return this.get(input.message.chatId, input.message.id);
      }
      throw error;
    }
  }

  async get(chatId: string, waMsgId: string): Promise<AssistantThreadRecord | undefined> {
    const lookup = whatsAppMessageIdLookup(waMsgId);
    if (lookup.ids.length === 0) {
      return undefined;
    }
    const row = await this.messageDelegate().findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId,
        OR: messageIdLookupWhere('providerMessageId', lookup),
        expiresAt: { gt: new Date() }
      }
    }) as AssistantThreadMessageRow | null;
    return row ? this.recordFromRow(row) : undefined;
  }

  async branchFrom(messageId: string, options: { maxDepth?: number | undefined } = {}): Promise<AssistantThreadBranch> {
    const maxDepth = normalizedMaxDepth(options.maxDepth);
    const rows: AssistantThreadMessageRow[] = [];
    const seen = new Set<string>();
    let current = await this.messageById(messageId);
    let missingQuotedMessageId: string | undefined;

    for (let depth = 0; current && depth < maxDepth; depth += 1) {
      if (seen.has(current.id)) {
        missingQuotedMessageId = current.providerMessageId;
        break;
      }
      seen.add(current.id);
      rows.push(current);
      if (!current.parentId) {
        break;
      }
      const parent = await this.messageById(current.parentId, current.threadId);
      if (!parent) {
        missingQuotedMessageId = current.quotedProviderMessageId ?? current.parentId;
        break;
      }
      current = parent;
    }

    if (current && !seen.has(current.id) && rows.length >= maxDepth) {
      missingQuotedMessageId = current.providerMessageId;
    }

    return {
      messages: rows.reverse().map((row) => this.recordFromRow(row)),
      partial: Boolean(missingQuotedMessageId),
      ...(missingQuotedMessageId ? { missingQuotedMessageId } : {})
    };
  }

  async deleteExpired(now: Date = new Date()): Promise<number> {
    const result = await this.threadDelegate().deleteMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        expiresAt: { lte: now }
      }
    });
    return result.count;
  }

  private async deleteExpiredIfDue(now: Date): Promise<void> {
    if (Date.now() < this.nextCleanupAt) {
      return;
    }
    this.nextCleanupAt = Date.now() + CLEANUP_INTERVAL_MS;
    await this.deleteExpired(now);
  }

  private async messageById(id: string, threadId?: string | undefined): Promise<AssistantThreadMessageRow | undefined> {
    const row = await this.messageDelegate().findFirst({
      where: {
        id,
        runtimeBindingId: this.runtimeBindingId,
        ...(threadId ? { threadId } : {}),
        expiresAt: { gt: new Date() }
      }
    }) as AssistantThreadMessageRow | null;
    return row ?? undefined;
  }

  private messageCreateData(
    input: RememberAssistantThreadMessageInput,
    threadId: string,
    parentId: string | undefined,
    scopeId: string
  ): Record<string, unknown> {
    return {
      runtimeBindingId: this.runtimeBindingId,
      threadId,
      ...(parentId ? { parentId } : {}),
      scopeId,
      role: input.role,
      providerMessageId: input.message.id,
      quotedProviderMessageId: input.message.replyTo?.messageId ?? null,
      chatId: input.message.chatId,
      actorWid: input.actor?.wid ?? input.message.authorWid ?? null,
      fromMe: input.message.fromMe,
      messageType: input.message.type,
      text: input.storeText === false ? '' : truncateThreadText(input.text ?? messageText(input.message)),
      source: input.source,
      messageTimestamp: input.message.timestamp,
      expiresAt: expiresAt(input.message.timestamp, this.ttlSeconds)
    };
  }

  private recordFromRow(row: AssistantThreadMessageRow): AssistantThreadRecord {
    return {
      id: row.id,
      threadId: row.threadId,
      ...(row.parentId ? { parentId: row.parentId } : {}),
      scopeId: row.scopeId,
      chatId: row.chatId,
      waMsgId: row.providerMessageId,
      ...(row.quotedProviderMessageId ? { replyToMessageId: row.quotedProviderMessageId } : {}),
      role: row.role === 'assistant' ? 'assistant' : 'user',
      ...(row.actorWid ? { actorWid: row.actorWid } : {}),
      fromMe: row.fromMe,
      timestamp: row.messageTimestamp.toISOString(),
      type: row.messageType,
      text: row.text,
      source: row.source,
      expiresAt: row.expiresAt.toISOString()
    };
  }

  private models(): AssistantThreadModels {
    return this.db as unknown as AssistantThreadModels;
  }

  private threadDelegate(): PrismaDelegate {
    return this.models().assistantThread;
  }

  private messageDelegate(): PrismaDelegate {
    return this.models().assistantThreadMessage;
  }
}

export async function resolveAssistantQuoteThread(
  input: ResolveAssistantQuoteThreadInput
): Promise<AssistantConversationContext | undefined> {
  if (!input.message.replyTo) {
    return undefined;
  }

  const quoted = await input.store.get(input.message.chatId, input.message.replyTo.messageId);
  if (!quoted || quoted.role !== 'assistant' || quoted.scopeId !== input.scopeId) {
    return undefined;
  }

  const branch = await input.store.branchFrom(quoted.id, { maxDepth: input.maxDepth });
  if (branch.messages.length === 0) {
    return undefined;
  }

  return {
    source: 'quote_thread',
    partial: branch.partial,
    messages: [
      ...branch.messages.map(conversationMessageFromRecord),
      currentConversationMessage(input.message, input.actor, input.question)
    ],
    ...(branch.missingQuotedMessageId ? { missingQuotedMessageId: branch.missingQuotedMessageId } : {})
  };
}

export async function rememberOutboundAssistantThreadMessage(input: {
  store: AssistantThreadStore;
  message: NormalizedMessage;
  source: string;
}): Promise<void> {
  if (!input.message.fromMe || !input.message.replyTo) {
    return;
  }
  const quoted = await input.store.get(input.message.chatId, input.message.replyTo.messageId);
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

async function parentRecordForRemember(
  store: Pick<AssistantThreadStore, 'get'>,
  input: RememberAssistantThreadMessageInput
): Promise<AssistantThreadRecord | undefined> {
  if (!input.message.replyTo) {
    return undefined;
  }
  const quoted = await store.get(input.message.chatId, input.message.replyTo.messageId);
  if (input.role === 'assistant') {
    return quoted?.role === 'user' ? quoted : undefined;
  }
  return quoted?.role === 'assistant' && quoted.scopeId === input.scopeId ? quoted : undefined;
}

function conversationMessageFromRecord(record: AssistantThreadRecord): AssistantConversationMessage {
  return {
    role: record.role,
    waMsgId: record.waMsgId,
    ...(record.replyToMessageId ? { replyToMessageId: record.replyToMessageId } : {}),
    chatId: record.chatId,
    ...(record.actorWid ? { authorWid: record.actorWid } : {}),
    fromMe: record.fromMe,
    timestamp: record.timestamp,
    type: record.type,
    text: truncateThreadText(record.text),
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
    ...(message.replyTo ? { replyToMessageId: message.replyTo.messageId } : {}),
    chatId: message.chatId,
    authorWid: actor.wid,
    fromMe: message.fromMe,
    timestamp: message.timestamp.toISOString(),
    type: message.type,
    text: truncateThreadText(question),
    source: 'current_message'
  };
}

function assistantSourceParts(
  source: string,
  invocation: AssistantInvocationKind | undefined,
  chatSurface: AssistantChatSurface | undefined
): { invocation: AssistantInvocationKind; chatSurface: AssistantChatSurface } {
  const [sourceSurface, sourceInvocation] = source.split(':');
  return {
    invocation: invocation ?? (isAssistantInvocationKind(sourceInvocation) ? sourceInvocation : 'direct'),
    chatSurface: chatSurface ?? (isAssistantChatSurface(sourceSurface) ? sourceSurface : 'private')
  };
}

function isAssistantInvocationKind(value: string | undefined): value is AssistantInvocationKind {
  return value === 'mention' || value === 'direct' || value === 'quote';
}

function isAssistantChatSurface(value: string | undefined): value is AssistantChatSurface {
  return value === 'group' || value === 'private';
}

function messageText(message: NormalizedMessage): string {
  return message.body.trim();
}

function truncateThreadText(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const characters = Array.from(normalized);
  return characters.length <= MAX_THREAD_TEXT_CHARACTERS
    ? normalized
    : `${characters.slice(0, Math.max(0, MAX_THREAD_TEXT_CHARACTERS - 3)).join('')}...`;
}

function normalizedMaxDepth(value: number | undefined): number {
  return Math.max(1, Math.floor(value ?? DEFAULT_MAX_DEPTH));
}

function expiresAt(timestamp: Date, ttlSeconds: number): Date {
  return new Date(timestamp.getTime() + ttlSeconds * 1000);
}

function messageIdLookupWhere(field: string, lookup: WhatsAppMessageIdLookup): Array<Record<string, unknown>> {
  return [
    { [field]: { in: lookup.ids } },
    ...(lookup.groupStanzaPrefix ? [{ [field]: { startsWith: lookup.groupStanzaPrefix } }] : [])
  ];
}

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}
