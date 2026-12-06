import { AsyncLocalStorage } from 'node:async_hooks';
import Redis from 'ioredis';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';
import type { OutboundSendResult, SendTextOptions, TransportAdapter } from '../transport/transportTypes';

/**
 * Which part of this bot account sent a message. Origins are hints for the
 * assistant: a message without one is still the account's own message.
 */
export type BotSendOriginKind = 'plugin' | 'assistant' | 'operator';

export interface BotSendOrigin {
  kind: BotSendOriginKind;
  pluginId?: string | undefined;
  /** The incoming message this send answered, such as a member's command. */
  triggerMessageId?: string | undefined;
  /** Sent by a plugin's scheduled job rather than in answer to a message. */
  scheduled?: true | undefined;
}

export const ASSISTANT_SEND_ORIGIN_PLUGIN_ID = 'official.nl-assistant';
/** Long enough for the assistant's recent-activity window and ordinary quote replies. */
export const BOT_SEND_ORIGIN_TTL_SECONDS = 30 * 24 * 60 * 60;

const sendOriginContext = new AsyncLocalStorage<BotSendOrigin>();
const ORIGIN_KINDS = new Set<BotSendOriginKind>(['plugin', 'assistant', 'operator']);
const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,159}$/i;
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_@.:+-]{1,200}$/;

export function botSendOriginForPlugin(
  pluginId: string,
  cause: { triggerMessageId?: string | undefined; scheduled?: boolean | undefined } = {}
): BotSendOrigin {
  const triggerMessageId = cause.triggerMessageId?.trim();
  return {
    kind: pluginId === ASSISTANT_SEND_ORIGIN_PLUGIN_ID ? 'assistant' : 'plugin',
    pluginId,
    ...(triggerMessageId && MESSAGE_ID_PATTERN.test(triggerMessageId) ? { triggerMessageId } : {}),
    ...(!triggerMessageId && cause.scheduled ? { scheduled: true as const } : {})
  };
}

/** Sends started inside `operation` are attributed to `origin`. The innermost origin wins. */
export function withBotSendOrigin<T>(origin: BotSendOrigin | undefined, operation: () => T): T {
  return origin ? sendOriginContext.run(origin, operation) : operation();
}

export function currentBotSendOrigin(): BotSendOrigin | undefined {
  return sendOriginContext.getStore();
}

export function parseBotSendOrigin(value: unknown): BotSendOrigin | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== 'string' || !ORIGIN_KINDS.has(record.kind as BotSendOriginKind)) {
    return undefined;
  }
  const pluginId = typeof record.pluginId === 'string' && PLUGIN_ID_PATTERN.test(record.pluginId)
    ? record.pluginId
    : undefined;
  if (record.kind !== 'operator' && !pluginId) {
    return undefined;
  }
  const triggerMessageId = typeof record.triggerMessageId === 'string' && MESSAGE_ID_PATTERN.test(record.triggerMessageId)
    ? record.triggerMessageId
    : undefined;
  return {
    kind: record.kind as BotSendOriginKind,
    ...(pluginId ? { pluginId } : {}),
    ...(triggerMessageId ? { triggerMessageId } : {}),
    ...(!triggerMessageId && record.scheduled === true ? { scheduled: true as const } : {})
  };
}

/**
 * The stanza ID identifies one sent message regardless of how a source
 * serializes its key (with or without the group participant, phone or LID chat).
 */
export function botSendOriginMessageKey(messageId: string): string | undefined {
  const trimmed = messageId.trim();
  if (!trimmed) {
    return undefined;
  }
  return parseSerializedWhatsAppMessageId(trimmed)?.stanzaId ?? trimmed;
}

export interface BotSendOriginStore {
  record(input: { messageId: string; origin: BotSendOrigin }): Promise<void>;
  /** Returns origins keyed by the message IDs exactly as they were passed in. */
  lookup(messageIds: readonly string[]): Promise<Map<string, BotSendOrigin>>;
}

export class MemoryBotSendOriginStore implements BotSendOriginStore {
  private readonly origins = new Map<string, BotSendOrigin>();

  async record(input: { messageId: string; origin: BotSendOrigin }): Promise<void> {
    const key = botSendOriginMessageKey(input.messageId);
    if (key) {
      this.origins.set(key, input.origin);
    }
  }

  async lookup(messageIds: readonly string[]): Promise<Map<string, BotSendOrigin>> {
    const found = new Map<string, BotSendOrigin>();
    for (const messageId of messageIds) {
      const key = botSendOriginMessageKey(messageId);
      const origin = key ? this.origins.get(key) : undefined;
      if (origin) {
        found.set(messageId, origin);
      }
    }
    return found;
  }
}

export class RedisBotSendOriginStore implements BotSendOriginStore {
  constructor(
    private readonly redis: Pick<Redis, 'set' | 'mget'>,
    private readonly runtimeBindingId: string,
    private readonly ttlSeconds = BOT_SEND_ORIGIN_TTL_SECONDS
  ) {}

  async record(input: { messageId: string; origin: BotSendOrigin }): Promise<void> {
    const key = this.key(input.messageId);
    if (key) {
      await this.redis.set(key, JSON.stringify(input.origin), 'EX', this.ttlSeconds);
    }
  }

  async lookup(messageIds: readonly string[]): Promise<Map<string, BotSendOrigin>> {
    const keyed = messageIds.flatMap((messageId) => {
      const key = this.key(messageId);
      return key ? [{ messageId, key }] : [];
    });
    const found = new Map<string, BotSendOrigin>();
    if (keyed.length === 0) {
      return found;
    }
    const values = await this.redis.mget(...keyed.map((entry) => entry.key));
    keyed.forEach((entry, index) => {
      const origin = parseStoredOrigin(values[index]);
      if (origin) {
        found.set(entry.messageId, origin);
      }
    });
    return found;
  }

  private key(messageId: string): string | undefined {
    const messageKey = botSendOriginMessageKey(messageId);
    return messageKey ? `wabp:bot-send-origin:${this.runtimeBindingId}:${messageKey}` : undefined;
  }
}

export function createRedisBotSendOriginStore(
  redisUrl: string,
  runtimeBindingId: string
): BotSendOriginStore & { close(): Promise<void> } {
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  redis.on('error', () => undefined);
  const store = new RedisBotSendOriginStore(redis, runtimeBindingId);
  return {
    record: (input) => store.record(input),
    lookup: (messageIds) => store.lookup(messageIds),
    close: async () => {
      if (redis.status === 'end') {
        return;
      }
      try {
        await redis.quit();
      } catch {
        redis.disconnect();
      }
    }
  };
}

function parseStoredOrigin(value: string | null | undefined): BotSendOrigin | undefined {
  if (!value) {
    return undefined;
  }
  try {
    return parseBotSendOrigin(JSON.parse(value));
  } catch {
    return undefined;
  }
}

type RecordedSendMethod = 'sendText' | 'sendPoll' | 'sendMedia' | 'sendStickerPack' | 'sendContacts' | 'sendDocument' | 'sendScheduledEvent';

const RECORDED_SEND_METHODS = new Set<string>([
  'sendText',
  'sendPoll',
  'sendMedia',
  'sendStickerPack',
  'sendContacts',
  'sendDocument',
  'sendScheduledEvent'
] satisfies RecordedSendMethod[]);

/**
 * Records which part of the account sent each message, using the origin of the
 * surrounding async context. Recording never delays or fails the send itself,
 * and authentication codes are never recorded.
 */
export function createSendOriginRecordingTransport<T extends TransportAdapter>(
  transport: T,
  options: { store: BotSendOriginStore; onError?: ((error: unknown) => void) | undefined }
): T {
  const remember = (result: OutboundSendResult | null | undefined): void => {
    const origin = currentBotSendOrigin();
    const messageId = result?.messageId;
    if (!origin || !messageId) {
      return;
    }
    void options.store.record({ messageId, origin }).catch((error: unknown) => options.onError?.(error));
  };
  return new Proxy(transport, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      if (typeof property !== 'string' || !RECORDED_SEND_METHODS.has(property)) {
        return value.bind(target);
      }
      return async (...args: unknown[]) => {
        const result = await (value as (...callArgs: unknown[]) => Promise<OutboundSendResult | null>).apply(target, args);
        if (!(property === 'sendText' && (args[2] as SendTextOptions | undefined)?.sensitiveContent)) {
          remember(result);
        }
        return result;
      };
    }
  }) as T;
}
