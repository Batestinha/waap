import { EventEmitter } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_EVENT_STREAM_PATH, createChatEventStream } from '../src/platform/operatorConsole/chatEventStream';
import type { ChatEvent } from '../src/platform/chatEvents/chatEventContract';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { OperatorConsoleAuthenticationError } from '../src/platform/operatorConsole/authProvider';

const resync = 'data: {"kind":"resync"}\n\n';

function createHarness() {
  const subscriptions = new Set<{ bindings: readonly string[]; notify: (event: ChatEvent) => void; connected: () => void }>();
  const unsubscribe = vi.fn();
  const subscriber = {
    subscribe: vi.fn((bindings: readonly string[], notify: (event: ChatEvent) => void, connected: () => void) => {
      const row = { bindings, notify, connected };
      subscriptions.add(row);
      connected();
      return () => { subscriptions.delete(row); unsubscribe(); };
    }),
    close: vi.fn()
  };
  return { stream: createChatEventStream(subscriber), subscriber, unsubscribe, subscriptions };
}

function browser(crewId = 'crew-a') {
  const raw = Object.assign(new EventEmitter(), {
    destroyed: false, writeHead: vi.fn(), flushHeaders: vi.fn(), write: vi.fn(() => true), end: vi.fn(), destroy: vi.fn()
  });
  const reply = { raw, code: vi.fn().mockReturnThis(), send: vi.fn(), hijack: vi.fn() };
  return { raw, reply, request: { query: { crewId } } as FastifyRequest, fastifyReply: reply as unknown as FastifyReply };
}

afterEach(() => vi.useRealTimers());

describe('chat event stream', () => {
  it('uses the console auth guard and refuses unauthenticated and machine readers as the inbox does', async () => {
    const config = loadOperatorConsoleConfig({ repoRoot: process.cwd(), env: {} });
    const harness = createHarness();
    const authenticateRequest = vi.fn().mockRejectedValueOnce(new OperatorConsoleAuthenticationError(401, 'Sign in.'));
    authenticateRequest.mockResolvedValue({ authorizationKind: 'machine-e2e', permissions: { full: false }, operatorId: 'machine' });
    const crewInboxEventBindings = vi.fn();
    const server = createOperatorConsoleServer({
      config, chatEvents: harness.subscriber, auth: {
        originForHost: () => 'http://localhost:3100',
        browserAuthRoute: () => null,
        registerRoutes: () => undefined,
        authenticateRequest, requireCsrf: () => undefined
      } as never,
      operations: { crewInboxEventBindings } as never, accountRuntimes: {} as never,
      registry: { registerRoutes: () => undefined } as never, controlCatalog: {} as never
    });

    try {
      const url = CHAT_EVENT_STREAM_PATH + '?crewId=crew-a';
      expect((await server.inject({ url })).statusCode).toBe(401);
      expect((await server.inject({ url })).statusCode).toBe(403);
      expect((await server.inject({ url: CHAT_EVENT_STREAM_PATH + '?notifications=true' })).statusCode).toBe(403);
      expect((await server.inject({ method: 'POST', url: '/api/v1/operator-console/actions/crew.inbox',
        headers: { origin: 'http://localhost:3100' }, payload: { crewId: 'crew-a' } })).statusCode).toBe(403);
      expect(crewInboxEventBindings).not.toHaveBeenCalled();
      expect(harness.subscriber.subscribe).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
    expect(harness.subscriber.close).toHaveBeenCalledOnce();
  });

  it('uses server-resolved bindings and excludes another crew even if a callback delivers one', async () => {
    const harness = createHarness();
    const client = browser();
    const access = vi.fn(async () => ['employer', 'worker']);
    await harness.stream.open(client.request, client.fastifyReply, 'operator', access);

    expect(access).toHaveBeenCalledExactlyOnceWith('crew-a');
    const subscription = [...harness.subscriptions][0]!;
    expect(subscription.bindings).toEqual(['employer', 'worker']);
    expect(client.raw.writeHead).toHaveBeenCalledWith(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform',
      connection: 'keep-alive', 'x-accel-buffering': 'no'
    });
    const event = { v: 1, bindingId: 'worker', chatId: 'room@g.us', kind: 'message' } as const;
    subscription.notify({ ...event, bindingId: 'another-crew' });
    subscription.notify(event);
    subscription.connected();
    expect(client.raw.write.mock.calls).toEqual([[resync], ['data: ' + JSON.stringify(event) + '\n\n'], [resync]]);
    client.raw.emit('close');
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    expect(client.raw.listenerCount('drain')).toBe(0);
    harness.stream.close();
  });

  it('only carries message hints on the operator notification stream', async () => {
    const harness = createHarness();
    const client = browser();
    Object.assign(client.request, { query: { notifications: 'true' } });
    const access = vi.fn(async () => ['employer', 'worker']);
    await harness.stream.open(client.request, client.fastifyReply, 'operator', access);

    expect(access).toHaveBeenCalledExactlyOnceWith(undefined);
    const subscription = [...harness.subscriptions][0]!;
    const event = { v: 1, bindingId: 'worker', chatId: 'room@g.us', kind: 'message' } as const;
    for (const kind of ['presence', 'receipt', 'state'] as const) subscription.notify({ ...event, kind });
    subscription.notify({ ...event, bindingId: 'unknown' });
    subscription.notify(event);
    expect(client.raw.write.mock.calls).toEqual([[resync], ['data: ' + JSON.stringify(event) + '\n\n']]);
    harness.stream.close();
  });

  it.each(['session revoked', 'crew changed'])('closes on %s and releases its subscription', async cause => {
    vi.useFakeTimers();
    const harness = createHarness();
    const client = browser();
    const access = vi.fn<() => Promise<string[] | null>>().mockResolvedValueOnce(['employer']);
    if (cause === 'session revoked') access.mockRejectedValueOnce(new Error('Session revoked.'));
    else access.mockResolvedValueOnce(['employer', 'worker']);

    await harness.stream.open(client.request, client.fastifyReply, 'operator', access);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.raw.write).toHaveBeenLastCalledWith(': heartbeat\n\n');
    expect(client.raw.end).toHaveBeenCalledOnce();
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(access).toHaveBeenCalledTimes(2);
    harness.stream.close();
  });

  it('caps concurrent streams per operator, frees error slots and closes the rest at shutdown', async () => {
    const harness = createHarness();
    const access = async () => ['employer'];
    const clients = Array.from({ length: 8 }, () => browser());
    for (const client of clients.slice(0, 7)) await harness.stream.open(client.request, client.fastifyReply, 'operator', access);
    expect(clients[6]!.reply.code).toHaveBeenCalledExactlyOnceWith(429);
    expect(harness.subscriptions.size).toBe(6);
    await harness.stream.open(clients[7]!.request, clients[7]!.fastifyReply, 'other-operator', access);
    expect(harness.subscriptions.size).toBe(7);
    clients[0]!.raw.emit('error', new Error('Socket error'));
    expect(harness.unsubscribe).toHaveBeenCalledOnce();
    await harness.stream.open(clients[6]!.request, clients[6]!.fastifyReply, 'operator', access);
    harness.stream.close();
    expect(harness.subscriptions.size).toBe(0);
    expect(harness.unsubscribe).toHaveBeenCalledTimes(8);
    expect(clients.every(client => client.raw.destroy.mock.calls.length === 1)).toBe(true);
    expect(harness.subscriber.close).toHaveBeenCalledOnce();
  });

  it('drops hints while backpressured and retains only a resync flag', async () => {
    const harness = createHarness();
    const client = browser();
    client.raw.write.mockReturnValueOnce(false);
    await harness.stream.open(client.request, client.fastifyReply, 'operator', async () => ['employer']);
    const subscription = [...harness.subscriptions][0]!;
    for (let i = 0; i < 10; i++) subscription.notify({ v: 1, bindingId: 'employer', chatId: 'room@g.us', kind: 'message' });
    subscription.connected();
    expect(client.raw.write).toHaveBeenCalledOnce();
    client.raw.emit('drain');
    expect(client.raw.write.mock.calls).toEqual([[resync], [resync]]);
    harness.stream.close();
  });
});
