import { describe, expect, it, vi } from 'vitest';
import { createChatArchiveTransport } from '../src/platform/chatArchive';
import { TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT } from '../src/platform/transport/textChunking';
import type { OutboundSendResult, TransportAdapter } from '../src/platform/transport/transportTypes';

describe('chat archive transport capture', () => {
  it('never captures explicitly sensitive authentication messages or their explanations', async () => {
    const archiveMessageIfEligible = vi.fn();
    const base = transportMock();
    const transport = createChatArchiveTransport(base, { archive: { archiveMessageIfEligible } as never });
    await transport.sendText('recipient@c.us', '01234567', { sensitiveContent: 'authentication-code' } as never);
    expect(base.sendText).toHaveBeenCalledOnce();
    expect(archiveMessageIfEligible).not.toHaveBeenCalled();
  });

  it('archives the successful outbound text payload under the returned WhatsApp message id', async () => {
    const publish = vi.fn();
    const archiveMessageIfEligible = vi.fn(async () => ({
      archived: true as const,
      waMessageId: 'row-1',
      chatId: 'group@g.us',
      scopeIds: []
    }));
    const base = transportMock();
    const transport = createChatArchiveTransport(base, {
      archive: { archiveMessageIfEligible } as never,
      now: () => new Date('2026-07-27T10:41:16.000Z'),
      chatEvents: { publish }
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
      context: 'group'
    }), {});
    expect(publish).toHaveBeenCalledExactlyOnceWith('group@g.us', 'message');
    expect(archiveMessageIfEligible.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[0]!);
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
    });

    await transport.sendText('alice@c.us', 'hello');

    expect(archiveMessageIfEligible).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      body: expect.stringContaining('hello'),
      mentions: [expect.objectContaining({ wid: 'alice@c.us' })],
      context: 'group'
    }), {});
  });

  it('does not turn an archive failure into a duplicate outbound send retry', async () => {
    const base = transportMock();
    const transport = createChatArchiveTransport(base, {
      archive: {
        archiveMessageIfEligible: vi.fn(async () => {
          throw new Error('archive unavailable');
        })
      } as never,
    });

    await expect(transport.sendText('group@g.us', 'sent once')).resolves.toMatchObject({
      messageId: 'true_group@g.us_OUTBOUND_bot@c.us'
    });
    expect(base.sendText).toHaveBeenCalledOnce();
  });

  it('derives a distinct stable provider key for every archived text chunk', async () => {
    const base = transportMock();
    const transport = createChatArchiveTransport(base, {
      archive: {
        archiveMessageIfEligible: vi.fn(async () => ({
          archived: true as const,
          waMessageId: 'row-chunk',
          chatId: 'group@g.us',
          scopeIds: []
        }))
      } as never,
    });
    const first = 'A'.repeat(TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT - 10);

    await transport.sendText('group@g.us', `${first}\n\nSecond chunk`, {
      idempotencyKey: 'flow-step:session-1:step-1'
    });

    expect(base.sendText).toHaveBeenNthCalledWith(1, 'group@g.us', first, {
      idempotencyKey: 'flow-step:session-1:step-1:chunk:0'
    });
    expect(base.sendText).toHaveBeenNthCalledWith(2, 'group@g.us', 'Second chunk', {
      idempotencyKey: 'flow-step:session-1:step-1:chunk:1'
    });
  });

  it('archives outbound polls with the canonical provider-neutral payload', async () => {
    const archiveMessageIfEligible = vi.fn(async () => ({
      archived: true as const,
      waMessageId: 'row-poll',
      chatId: 'group@g.us',
      scopeIds: []
    }));
    const transport = createChatArchiveTransport(transportMock(), {
      archive: { archiveMessageIfEligible } as never,
    });

    await transport.sendPoll('group@g.us', 'Dinner?', ['Yes', 'No'], { allowMultipleAnswers: true });

    expect(archiveMessageIfEligible).toHaveBeenCalledWith(expect.objectContaining({
      type: 'poll_creation',
      body: 'Dinner?',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Dinner?',
          options: [
            expect.objectContaining({ name: '1) Yes', ordinal: 1, id: expect.stringMatching(/^[a-f0-9]{64}$/) }),
            expect.objectContaining({ name: '2) No', ordinal: 2, id: expect.stringMatching(/^[a-f0-9]{64}$/) })
          ],
          selectableOptionsCount: 0,
          allowAddOption: false,
          hideParticipantName: false
        }
      }
    }), {});
  });

  it('records whether each of its own sends was view-once', async () => {
    const archiveMessageIfEligible = vi.fn(async () => ({ archived: true as const, waMessageId: 'row-1', chatId: 'group@g.us', scopeIds: [] }));
    const transport = createChatArchiveTransport(transportMock(), { archive: { archiveMessageIfEligible } as never });
    const photo = { filename: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('jpeg') };
    await transport.sendMedia('group@g.us', photo, { caption: 'once', viewOnce: true });
    await transport.sendMedia('group@g.us', photo, { caption: 'kept' });
    const audio = { filename: 'voice.ogg', mimeType: 'audio/ogg', buffer: Buffer.from('audio') };
    await transport.sendMedia('group@g.us', audio, { voice: true, viewOnce: true });
    await transport.sendMedia('group@g.us', audio, { voice: true });
    await transport.sendMedia('group@g.us', audio, { viewOnce: true });
    await transport.sendDocument('group@g.us', { filename: 'plan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') });
    await transport.sendText('group@g.us', 'hello');
    await transport.sendPoll('group@g.us', 'When?', ['Today', 'Tomorrow']);
    const recorded = (archiveMessageIfEligible.mock.calls as unknown as Array<[{ type: string; privacy?: unknown }]>)
      .map(([message]) => [message.type, message.privacy]);
    // Disappearing stays unknown: the send does not say whether the chat had it on.
    expect(recorded).toEqual([
      ['image', { viewOnce: true }], ['image', { viewOnce: false }],
      ['ptt', { viewOnce: true }], ['ptt', { viewOnce: false }], ['audio', { viewOnce: false }],
      ['document', { viewOnce: false }],
      ['chat', { viewOnce: false }], ['poll_creation', { viewOnce: false }]
    ]);
  });

  it('archives outbound events with the canonical event payload', async () => {
    const archiveMessageIfEligible = vi.fn(async () => ({
      archived: true as const,
      waMessageId: 'row-event',
      chatId: 'group@g.us',
      scopeIds: []
    }));
    const base = transportMock();
    const transport = createChatArchiveTransport(base, {
      archive: { archiveMessageIfEligible } as never,
    });

    await transport.sendScheduledEvent('group@g.us', {
      title: 'Morning walk',
      description: 'Meet by the river',
      location: 'Riverside',
      startsAt: new Date('2026-08-03T09:30:00.000Z'),
      endsAt: new Date('2026-08-03T10:30:00.000Z'),
      timezone: 'Europe/Lisbon'
    }, 'console:walk');

    expect(base.sendScheduledEvent).toHaveBeenCalledWith(
      'group@g.us', expect.objectContaining({ title: 'Morning walk' }), 'console:walk',
    );

    expect(archiveMessageIfEligible).toHaveBeenCalledWith(expect.objectContaining({
      type: 'scheduled_event_creation',
      body: 'Morning walk',
      payload: {
        version: 1,
        kind: 'event',
        event: {
          title: 'Morning walk',
          description: 'Meet by the river',
          location: { name: 'Riverside' },
          startsAt: '2026-08-03T09:30:00.000Z',
          endsAt: '2026-08-03T10:30:00.000Z',
          cancelled: false,
          extraGuestsAllowed: false
        }
      }
    }), {});
  });
});

function transportMock(result: OutboundSendResult = {
  messageId: 'true_group@g.us_OUTBOUND_bot@c.us',
  remoteChatId: 'group@g.us'
}): TransportAdapter {
  return {
    sendText: vi.fn(async () => result),
    sendPoll: vi.fn(async () => result),
    sendScheduledEvent: vi.fn(async () => result),
    sendMedia: vi.fn(async () => result),
    sendDocument: vi.fn(async () => result),
    getCurrentBotWid: vi.fn(async () => 'bot@c.us')
  } as unknown as TransportAdapter;
}
