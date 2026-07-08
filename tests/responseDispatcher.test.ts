import { describe, expect, it, vi } from 'vitest';
import { MockTransportAdapter, type NormalizedMessage } from '../src/platform/transport/transportTypes';
import { dispatchCommandResponse, type CommandResponse } from '../src/adminBot/router/responseDispatcher';
import { resolveCommandMetadata } from '../src/adminBot/router/commandMetadata';
import type { OutboxService } from '../src/platform/outbox/outboxService';
import type { BotJobQueue } from '../src/platform/jobs/queue';

describe('dispatchCommandResponse', () => {
  it('enqueues text replies through the outbox when provided', async () => {
    const transport = new MockTransportAdapter();
    const enqueue = vi.fn<OutboxService['enqueue']>(async () => 'outbox-1');
    const add = vi.fn(async () => undefined);
    const response: CommandResponse = { kind: 'text', text: 'Queued reply' };

    await dispatchCommandResponse({
      message: normalizedMessage(),
      metadata: resolveCommandMetadata({ plane: 'system', interaction: 'private_same_chat', mutation: 'none' }),
      response,
      transport,
      outbox: { enqueue } as unknown as OutboxService,
      queue: { add } as unknown as BotJobQueue
    });

    expect(enqueue).toHaveBeenCalledWith({
      dedupeKey: 'command-response:message-1:user@c.us:0:text',
      chatId: 'user@c.us',
      payload: { kind: 'text', text: 'Queued reply' }
    });
    expect(add).toHaveBeenCalledWith(
      'outbox.send',
      { type: 'outbox.send', payload: { limit: 25 } },
      expect.objectContaining({ attempts: 3 })
    );
    expect(transport.sentMessages).toHaveLength(0);
  });

  it('keeps direct transport sends when no outbox is supplied', async () => {
    const transport = new MockTransportAdapter();

    await dispatchCommandResponse({
      message: normalizedMessage(),
      metadata: resolveCommandMetadata({ plane: 'system', interaction: 'private_same_chat', mutation: 'none' }),
      response: { kind: 'text', text: 'Direct reply' },
      transport
    });

    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'user@c.us',
        kind: 'text',
        payload: { text: 'Direct reply' }
      }
    ]);
  });

  it('preserves quoted message ids for queued and direct replies', async () => {
    const transport = new MockTransportAdapter();
    const enqueue = vi.fn<OutboxService['enqueue']>(async () => 'outbox-1');

    await dispatchCommandResponse({
      message: normalizedMessage(),
      metadata: resolveCommandMetadata({ plane: 'system', interaction: 'private_same_chat', mutation: 'none' }),
      response: { kind: 'text', text: 'Queued quote', quotedMessageId: 'quoted-1' },
      transport,
      outbox: { enqueue } as unknown as OutboxService
    });

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      payload: { kind: 'text', text: 'Queued quote', quotedMessageId: 'quoted-1' }
    }));

    await dispatchCommandResponse({
      message: normalizedMessage(),
      metadata: resolveCommandMetadata({ plane: 'system', interaction: 'private_same_chat', mutation: 'none' }),
      response: { kind: 'text', text: 'Direct quote', quotedMessageId: 'quoted-2' },
      transport
    });

    expect(transport.sentMessages.at(-1)).toMatchObject({
      chatId: 'user@c.us',
      kind: 'text',
      payload: {
        text: 'Direct quote',
        options: { quotedMessageId: 'quoted-2' }
      }
    });
  });
});

function normalizedMessage(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'user@c.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/help',
    hasMedia: false,
    links: [],
    mentionedWids: [],
    context: 'private'
  };
}
