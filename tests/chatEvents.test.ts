import Redis from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatEventPublisher, createChatEventSubscriber } from '../src/platform/chatEvents/chatEvents';

const channel = 'wabp:chat-events:binding-a';
const message = { v: 1, bindingId: 'binding-a', chatId: 'crew@g.us', kind: 'message' };

function fakeRedis() {
  // A lazy client gives the fake the real event signatures. All I/O is intercepted.
  const client = new Redis({ lazyConnect: true });
  const redis = Object.assign(client, {
    ready() { client.status = 'ready'; client.emit('ready'); },
    drop() { client.status = 'close'; client.emit('close'); },
    connect: vi.fn(async () => redis.ready()),
    subscribe: vi.fn(async (..._channels: string[]) => 1),
    unsubscribe: vi.fn(async (..._channels: string[]) => 0),
    publish: vi.fn(async (_channel: string, _message: string) => 1),
    disconnect: vi.fn(() => redis.drop())
  });
  return redis;
}

afterEach(() => vi.useRealTimers());

describe('chat event publisher', () => {
  it('coalesces by chat and kind, with a trailing publish after the last change', async () => {
    vi.useFakeTimers();
    const redis = fakeRedis();
    const publisher = createChatEventPublisher(redis, 'binding-a');

    publisher.publish(message.chatId, 'message');
    expect(redis.publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(redis.publish).toHaveBeenCalledExactlyOnceWith(channel, JSON.stringify(message));

    publisher.publish(message.chatId, 'message');
    publisher.publish(message.chatId, 'message');
    publisher.publish(message.chatId, 'receipt');
    await vi.advanceTimersByTimeAsync(50);
    expect(redis.publish).toHaveBeenCalledTimes(2);
    expect(JSON.parse(redis.publish.mock.calls[1]![1])).toMatchObject({ kind: 'receipt' });
    await vi.advanceTimersByTimeAsync(250);
    expect(redis.publish).toHaveBeenCalledTimes(3);
    expect(redis.publish).toHaveBeenLastCalledWith(channel, JSON.stringify(message));
    await vi.advanceTimersByTimeAsync(250);
    expect(redis.publish).toHaveBeenCalledTimes(3);
    publisher.close();
  });

  it('isolates Redis rejection and keeps phone addresses out of the payload', async () => {
    vi.useFakeTimers();
    const redis = fakeRedis();
    redis.publish.mockRejectedValueOnce(new Error('Redis unavailable'));
    const publisher = createChatEventPublisher(redis, 'binding-a');
    expect(publisher.publish('351912345678@s.whatsapp.net', 'message')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10);
    const wire = redis.publish.mock.calls[0]![1];
    expect(wire).not.toContain('351912345678');
    expect(JSON.parse(wire)).toEqual({ v: 1, bindingId: 'binding-a', chatId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), kind: 'message' });
    publisher.publish(message.chatId, 'message');
    await vi.advanceTimersByTimeAsync(10);
    expect(redis.publish).toHaveBeenLastCalledWith(channel, JSON.stringify(message));
    publisher.close();
    expect(redis.disconnect).toHaveBeenCalledOnce();
  });

  it('bounds pending hints while disconnected', async () => {
    vi.useFakeTimers();
    const redis = fakeRedis();
    redis.drop();
    const publisher = createChatEventPublisher(redis, 'binding-a');
    for (let id = 0; id < 1500; id++) publisher.publish(`${id}@g.us`, 'message');
    redis.ready();
    await vi.advanceTimersByTimeAsync(2000);
    expect(redis.publish).toHaveBeenCalledTimes(1024);
    publisher.close();
  });
});

describe('chat event subscriber', () => {
  it('drops invalid, oversized, private-phone and cross-channel payloads', async () => {
    const redis = fakeRedis();
    const subscriber = createChatEventSubscriber(redis);
    const listener = vi.fn();
    const ready = vi.fn();
    subscriber.subscribe(['binding-a'], listener, ready);
    await Promise.resolve();
    expect(ready).toHaveBeenCalledOnce();

    for (const payload of [
      '{', JSON.stringify({ ...message, v: 2 }), JSON.stringify({ ...message, body: 'private' }),
      JSON.stringify({ ...message, bindingId: 'binding-b' }), JSON.stringify({ ...message, kind: 'edited' }),
      JSON.stringify({ ...message, chatId: '351912345678@c.us' }), ' '.repeat(1024) + JSON.stringify(message)
    ]) redis.emit('message', channel, payload);
    redis.emit('message', 'wabp:chat-events:binding-b', JSON.stringify(message));
    expect(listener).not.toHaveBeenCalled();
    redis.emit('message', channel, JSON.stringify(message));
    expect(listener).toHaveBeenCalledExactlyOnceWith(message);
    subscriber.close();
  });

  it('resubscribes the current bindings on reconnect and unsubscribes only the last listener', async () => {
    const redis = fakeRedis();
    const subscriber = createChatEventSubscriber(redis);
    const ready = vi.fn();
    const leaveA = subscriber.subscribe(['binding-a'], vi.fn(), ready);
    const leaveSecondA = subscriber.subscribe(['binding-a', 'binding-b'], vi.fn(), vi.fn());
    await Promise.resolve();
    await Promise.resolve();
    expect(redis.connect).toHaveBeenCalledOnce();
    expect(redis.subscribe.mock.calls).toEqual([[channel], ['wabp:chat-events:binding-b']]);
    leaveA();
    await Promise.resolve();
    expect(redis.unsubscribe).not.toHaveBeenCalled();

    redis.drop();
    redis.ready();
    await Promise.resolve();
    expect(redis.subscribe).toHaveBeenLastCalledWith(channel, 'wabp:chat-events:binding-b');
    expect(ready).toHaveBeenCalledOnce();
    leaveSecondA();
    await Promise.resolve();
    expect(redis.unsubscribe).toHaveBeenCalledExactlyOnceWith(channel, 'wabp:chat-events:binding-b');
    subscriber.close();
  });
});
