import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { chatResync, type ChatEventHint } from '../chatEvents/chatEventContract';
import type { ChatEventSubscriber } from '../chatEvents/chatEvents';

export const CHAT_EVENT_STREAM_PATH = '/api/v1/whatsapp/chat-events';
const STREAMS_PER_OPERATOR = 24;
const HEARTBEAT_MS = 20_000;
const querySchema = z.union([
  z.object({ crewId: z.string().trim().min(1) }).strict(),
  z.object({ notifications: z.literal('true') }).strict()
]);

export function createChatEventStream(subscriber: ChatEventSubscriber) {
  const streams = new Map<string, Set<() => void>>();
  let stopping = false;

  return {
    async open(request: FastifyRequest, reply: FastifyReply, operatorId: string, access: (crewId: string | undefined) => Promise<string[] | null>) {
      const raw = reply.raw;
      if (raw.destroyed || request.raw.aborted) return;
      const query = querySchema.parse(request.query);
      const crewId = 'crewId' in query ? query.crewId : undefined;
      const streamOwner = JSON.stringify([operatorId, crewId === undefined ? 'notifications' : 'inbox']);
      const owned = streams.get(streamOwner) ?? new Set();
      if (owned.size >= STREAMS_PER_OPERATOR) return reply.code(429).send({ error: 'Too many chat event streams.' });
      if (stopping) return reply.code(503).send({ error: 'Chat event stream is unavailable.' });

      let closed = false;
      let blocked = false;
      let blockedAtHeartbeat = false;
      let needsResync = false;
      let checking = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let initialSync: ReturnType<typeof setTimeout> | undefined;
      let missedWhileChecking = false;
      let unsubscribe: (() => void) | undefined;

      function cleanup() {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearTimeout(initialSync);
        raw.off('close', cleanup);
        raw.off('error', stop);
        raw.off('drain', drain);
        unsubscribe?.();
        owned.delete(stop);
        if (!owned.size) streams.delete(streamOwner);
      }
      function end() {
        cleanup();
        if (!raw.destroyed) raw.end();
      }
      function stop() {
        cleanup();
        raw.destroy();
      }
      function write(frame: string) {
        if (closed || blocked) return;
        try {
          blocked = !raw.write(frame);
        } catch {
          stop();
        }
      }
      function send(hint: ChatEventHint) {
        if (hint.kind === 'resync') needsResync = blocked;
        write('data: ' + JSON.stringify(hint) + '\n\n');
      }
      function drain() {
        blocked = false;
        blockedAtHeartbeat = false;
        if (needsResync) send(chatResync);
      }

      owned.add(stop);
      streams.set(streamOwner, owned);
      raw.once('close', cleanup);
      raw.once('error', stop);
      try {
        const bindings = await access(crewId);
        if (closed) return;
        if (!bindings) {
          cleanup();
          return reply.code(403).send({ error: 'Chat inbox access is required.' });
        }

        reply.hijack();
        raw.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no'
        });
        raw.flushHeaders();
        raw.on('drain', drain);
        const bindingSet = new Set(bindings);
        // Usually the first resync follows Redis's subscription acknowledgement.
        // If Redis is down, the browser still gets an initial resync.
        initialSync = setTimeout(() => send(chatResync), 1000);
        initialSync.unref();
        unsubscribe = subscriber.subscribe(bindings, event => {
          if (!bindingSet.has(event.bindingId) || (crewId === undefined && event.kind !== 'message')) return;
          if (!checking) send(event);
          else missedWhileChecking = true;
        }, () => {
          clearTimeout(initialSync);
          if (!checking) send(chatResync);
          else missedWhileChecking = true;
        });
        if (closed) unsubscribe();
        else {
          heartbeat = setInterval(() => {
            if (blockedAtHeartbeat) return stop();
            write(': heartbeat\n\n');
            blockedAtHeartbeat = blocked;
            if (checking || closed) return;
            checking = true;
            void access(crewId).then(current => {
              if (closed) return;
              if (!current || new Set(current).size !== bindingSet.size || current.some(id => !bindingSet.has(id))) end();
              else if (missedWhileChecking) {
                missedWhileChecking = false;
                send(chatResync);
              }
            }, end).finally(() => { checking = false; });
          }, HEARTBEAT_MS);
          heartbeat.unref();
        }
      } catch (error) {
        cleanup();
        if (reply.sent) stop();
        else throw error;
      }
    },
    close() {
      stopping = true;
      for (const owned of streams.values()) for (const stop of owned) stop();
      subscriber.close();
    }
  };
}
