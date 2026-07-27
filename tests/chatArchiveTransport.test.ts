import { describe, expect, it, vi } from 'vitest';
import { createChatArchiveTransport } from '../src/platform/chatArchive';
import type { OutboundSendResult, TransportAdapter } from '../src/platform/transport/transportTypes';

describe('chat archive transport capture', () => {
  it('archives the successful outbound text payload under the returned WhatsApp message id', async () => {
    const archiveMessageIfEligible = vi.fn(async () => ({
      archived: true as const,
      waMessageId: 'row-1',
      chatId: 'group@g.us',
      scopeIds: []
    }));
    const base = transportMock();
    const transport = createChatArchiveTransport(base, {
      archive: { archiveMessageIfEligible } as never,
      policy: async () => ({ scopeIds: ['scope-1'] }),
      now: () => new Date('2026-07-27T10:41:16.000Z')
    });

    await expect(transport.sendText('group@g.us', 'weather report', {
      mentionedWids: ['alice@c.us'],
      quotedMessageId: 'question-1'
    })).resolves.toEqual({
      messageId: 'true_group@g.us_OUTBOUND_bot@c.us',
      remoteChatId: 'group@g.us'
    });

    expect(archiveMessageIfEligible).toHaveBeenCalledWith(expect.objectContaining({
      id: 'true_group@g.us_OUTBOUND_bot@c.us',
      chatId: 'group@g.us',
      authorWid: 'bot@c.us',
      senderWid: 'bot@c.us',
      fromMe: true,
      timestamp: new Date('2026-07-27T10:41:16.000Z'),
      type: 'chat',
      body: 'weather report',
      hasMedia: false,
      mentions: [{
        wid: 'alice@c.us',
        token: '@alice'
      }],
      replyTo: {
        messageId: 'question-1'
      },
      context: 'group',
      decodeStatus: 'decoded'
    }), { scopeIds: ['scope-1'] }, {});
  });

  it('archives the actual private fallback destination and formatted payload', async () => {
    const archiveMessageIfEligible = vi.fn(async () => ({
      archived: true as const,
      waMessageId: 'row-1',
      chatId: 'group@g.us',
      scopeIds: []
    }));
    const base = transportMock({
      messageId: 'true_group@g.us_FALLBACK_bot@c.us',
      remoteChatId: 'group@g.us',
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['alice@c.us'],
        reason: 'private delivery unavailable'
      }
    });
    const transport = createChatArchiveTransport(base, {
      archive: { archiveMessageIfEligible } as never,
      policy: async () => ({})
    });

    await transport.sendText('alice@c.us', 'hello');

    expect(archiveMessageIfEligible).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      body: expect.stringContaining('hello'),
      mentions: [expect.objectContaining({ wid: 'alice@c.us' })],
      context: 'group'
    }), {}, {});
  });

  it('does not turn an archive failure into a duplicate outbound send retry', async () => {
    const base = transportMock();
    const transport = createChatArchiveTransport(base, {
      archive: {
        archiveMessageIfEligible: vi.fn(async () => {
          throw new Error('archive unavailable');
        })
      } as never,
      policy: async () => ({})
    });

    await expect(transport.sendText('group@g.us', 'sent once')).resolves.toMatchObject({
      messageId: 'true_group@g.us_OUTBOUND_bot@c.us'
    });
    expect(base.sendText).toHaveBeenCalledOnce();
  });
});

function transportMock(result: OutboundSendResult = {
  messageId: 'true_group@g.us_OUTBOUND_bot@c.us',
  remoteChatId: 'group@g.us'
}): TransportAdapter {
  return {
    sendText: vi.fn(async () => result),
    getCurrentBotWid: vi.fn(async () => 'bot@c.us')
  } as unknown as TransportAdapter;
}
