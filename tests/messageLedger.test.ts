import { describe, expect, it, vi } from 'vitest';
import { MessageLedger } from '../src/platform/transport/messageLedger';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('MessageLedger', () => {
  it('stores a hashed inbound message body and processed timestamp', async () => {
    const upsert = vi.fn();
    const ledger = new MessageLedger({
      waMessage: { findUnique: vi.fn(async () => null), upsert }
    } as never, 'test-bot', 'test-bot');

    await ledger.remember(message());

    expect(upsert).toHaveBeenCalledWith({
      where: { runtimeBindingId_waMsgId: { runtimeBindingId: 'test-bot', waMsgId: 'msg-1' } },
      create: expect.objectContaining({
        runtimeBindingId: 'test-bot',
        waMsgId: 'msg-1',
        chatId: 'chat@g.us',
        authorWid: 'user@c.us',
        bodyHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        processedAt: expect.any(Date)
      }),
      update: expect.objectContaining({
        bodyHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        processedAt: expect.any(Date)
      })
    });
  });

  it('recognizes known bot-sent messages in the same chat', async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'row-1' });
    const ledger = new MessageLedger({
      waMessage: { findFirst }
    } as never, 'test-bot', 'test-bot');

    await expect(ledger.isKnownBotMessage({
      waMsgId: 'bot-message-1',
      chatId: 'chat@g.us'
    })).resolves.toBe(true);

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: 'chat@g.us',
        fromMe: true,
        OR: [{ waMsgId: { in: ['bot-message-1'] } }]
      },
      select: { id: true }
    });
  });

  it('recognizes bot-sent group messages when WhatsApp drops a participant device suffix in quotes', async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'row-1' });
    const ledger = new MessageLedger({
      waMessage: { findFirst }
    } as never, 'test-bot', 'test-bot');

    await expect(ledger.isKnownBotMessage({
      waMsgId: 'true_chat@g.us_3EB0GROUP_100000000000021@lid',
      chatId: 'chat@g.us'
    })).resolves.toBe(true);

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: 'chat@g.us',
        fromMe: true,
        OR: [
          {
            waMsgId: {
              in: [
                'true_chat@g.us_3EB0GROUP_100000000000021@lid',
                'true_chat@g.us_3EB0GROUP'
              ]
            }
          },
          { waMsgId: { startsWith: 'true_chat@g.us_3EB0GROUP_' } }
        ]
      },
      select: { id: true }
    });
  });

  it('persists messages explicitly admitted by the runtime without applying transport semantics', async () => {
    const upsert = vi.fn();
    const ledger = new MessageLedger({
      waMessage: { findUnique: vi.fn(async () => null), upsert }
    } as never, 'test-bot', 'test-bot');

    await ledger.remember(message({
      type: 'protocol',
      body: '',
      fromMe: true
    }));

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        messageType: 'protocol',
        bodyHash: null
      })
    }));
  });
});

function message(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'msg-1',
    chatId: 'chat@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/help',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...overrides
  };
}
