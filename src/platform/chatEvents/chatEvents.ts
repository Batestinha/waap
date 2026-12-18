import { createHash } from 'node:crypto';
import Redis from 'ioredis';
import { CHAT_EVENT_ID_MAX_LENGTH, CHAT_EVENT_MAX_BYTES, parseChatEvent, publicChatEventId, type ChatEvent } from './chatEventContract';

const COALESCE_MS = 250;
const MAX_PENDING = 1024;
const MAX_PUBLISH_BATCH = 32;
const channelFor = (bindingId: string) => 'wabp:chat-events:' + bindingId;

export function chatEventId(chatId: string): string {
  return publicChatEventId.test(chatId) ? chatId : 'sha256:' + createHash('sha256').update(chatId).digest('hex');
}

export interface ChatEventPublisher {
  publish(chatId: string, kind: ChatEvent['kind']): void;
  close(): void;
}

export interface ChatEventSubscriber {
  subscribe(bindingIds: readonly string[], listener: (event: ChatEvent) => void, onReady: () => void): () => void;
  close(): void;
}

type RedisPublisher = Pick<Redis, 'on' | 'connect' | 'disconnect' | 'publish' | 'status'>;
type RedisSubscriber = Pick<Redis, 'on' | 'connect' | 'disconnect' | 'subscribe' | 'unsubscribe' | 'status'>;

function createConnection(url: string) {
  const redis = new Redis(url, {
    lazyConnect: true, enableOfflineQueue: false, autoResubscribe: false,
    autoResendUnfulfilledCommands: false, maxRetriesPerRequest: 0, socketTimeout: 2000
  });
  redis.on('error', () => undefined);
  return redis;
}

export function createRedisChatEventPublisher(url: string, bindingId: string): ChatEventPublisher {
  return createChatEventPublisher(createConnection(url), bindingId);
}

export function createChatEventPublisher(redis: RedisPublisher, bindingId: string): ChatEventPublisher {
  const pending = new Map<string, { event: ChatEvent; dirty: boolean; next: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = false;
  let closed = false;

  function schedule(): void {
    if (closed || sending || timer || !pending.size || (redis.status !== 'ready' && redis.status !== 'wait')) return;
    let next = Infinity;
    for (const entry of pending.values()) next = Math.min(next, entry.next);
    timer = setTimeout(flush, Math.max(0, next - Date.now()));
    timer.unref();
  }

  function flush(): void {
    timer = undefined;
    if (closed) return;
    if (redis.status === 'wait') {
      void redis.connect().catch(() => undefined);
      return;
    }
    if (redis.status !== 'ready') return;
    const now = Date.now();
    const batch: ChatEvent[] = [];
    for (const [key, entry] of pending) {
      if (entry.next > now) continue;
      if (!entry.dirty) {
        pending.delete(key);
      } else if (batch.length < MAX_PUBLISH_BATCH) {
        batch.push(entry.event);
        entry.dirty = false;
        entry.next = now + COALESCE_MS;
      }
    }
    if (!batch.length) return schedule();
    sending = true;
    void Promise.allSettled(batch.map(async event => {
      const payload = JSON.stringify(event);
      if (Buffer.byteLength(payload) <= CHAT_EVENT_MAX_BYTES) await redis.publish(channelFor(bindingId), payload);
    })).then(() => { sending = false; schedule(); });
  }

  redis.on('ready', schedule);
  return {
    publish(chatId, kind) {
      if (closed || !chatId || chatId.length > CHAT_EVENT_ID_MAX_LENGTH) return;
      const key = kind + ':' + chatId;
      const entry = pending.get(key);
      if (entry) {
        entry.dirty = true;
        return;
      }
      if (pending.size >= MAX_PENDING) return;
      const wireId = chatEventId(chatId);
      pending.set(key, { event: { v: 1, bindingId, chatId: wireId, kind }, dirty: true, next: Date.now() });
      // A new key can be ready earlier than a scheduled trailing publish.
      clearTimeout(timer);
      timer = undefined;
      schedule();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      pending.clear();
      redis.disconnect();
    }
  };
}

export function createRedisChatEventSubscriber(url: string): ChatEventSubscriber {
  return createChatEventSubscriber(createConnection(url));
}

interface Subscription {
  listener: (event: ChatEvent) => void;
  onReady: () => void;
  ready: boolean;
}

export function createChatEventSubscriber(redis: RedisSubscriber): ChatEventSubscriber {
  const subscriptions = new Set<Subscription>();
  const desired = new Map<string, Set<Subscription>>();
  const subscribed = new Set<string>();
  let generation = 0;
  let reconciling = false;
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  async function reconcile(): Promise<void> {
    if (closed || reconciling || retry || redis.status !== 'ready') return;
    reconciling = true;
    const current = generation;
    try {
      while (!closed && current === generation && redis.status === 'ready') {
        const add = [...desired.keys()].filter(channel => !subscribed.has(channel));
        const remove = [...subscribed].filter(channel => !desired.has(channel));
        if (!add.length && !remove.length) {
          for (const subscription of subscriptions) {
            if (subscription.ready) continue;
            subscription.ready = true;
            subscription.onReady();
          }
          break;
        }
        // Re-evaluate the desired set after each Redis acknowledgement.
        if (add.length) {
          await redis.subscribe(...add);
          if (!closed && current === generation) add.forEach(channel => subscribed.add(channel));
        } else {
          await redis.unsubscribe(...remove);
          if (!closed && current === generation) remove.forEach(channel => subscribed.delete(channel));
        }
      }
    } catch {
      if (!closed && current === generation && redis.status === 'ready') {
        retry = setTimeout(() => { retry = undefined; void reconcile(); }, 1000);
        retry.unref();
      }
    } finally {
      reconciling = false;
      if (!closed && current !== generation) void reconcile();
    }
  }

  redis.on('ready', () => void reconcile());
  redis.on('close', () => {
    generation++;
    subscribed.clear();
    for (const subscription of subscriptions) subscription.ready = false;
  });
  redis.on('message', (channel, payload) => {
    const listeners = desired.get(channel);
    if (!listeners || Buffer.byteLength(payload) > CHAT_EVENT_MAX_BYTES) return;
    const event = parseChatEvent(payload);
    if (!event || channel !== channelFor(event.bindingId)) return;
    for (const subscription of listeners) {
      if (subscription.ready) subscription.listener(event);
    }
  });

  return {
    subscribe(bindingIds, listener, onReady) {
      if (closed) return () => undefined;
      const channels = [...new Set(bindingIds.map(channelFor))];
      const subscription = { listener, onReady, ready: false };
      subscriptions.add(subscription);
      for (const channel of channels) {
        const listeners = desired.get(channel) ?? new Set();
        listeners.add(subscription);
        desired.set(channel, listeners);
      }
      if (redis.status === 'wait') void redis.connect().catch(() => undefined);
      void reconcile();
      return () => {
        if (!subscriptions.delete(subscription)) return;
        for (const channel of channels) {
          const listeners = desired.get(channel);
          listeners?.delete(subscription);
          if (!listeners?.size) desired.delete(channel);
        }
        void reconcile();
      };
    },
    close() {
      closed = true;
      clearTimeout(retry);
      desired.clear();
      subscribed.clear();
      subscriptions.clear();
      redis.disconnect();
    }
  };
}
