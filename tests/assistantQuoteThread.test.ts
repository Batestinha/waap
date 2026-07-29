import { describe, expect, it, vi } from 'vitest';
import { PrismaAssistantThreadStore } from '../src/platform/nlAssistant/quoteThread';

describe('PrismaAssistantThreadStore', () => {
  it('looks up group quote-thread messages by stanza when participant device suffixes differ', async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 'thread-message-1',
      runtimeBindingId: 'runtime-1',
      threadId: 'thread-1',
      parentId: null,
      scopeId: 'scope-1',
      role: 'assistant',
      providerMessageId: 'true_group@g.us_3EB0BOT_219606660714619:42@lid',
      quotedProviderMessageId: 'false_group@g.us_3EB0USER_admin@c.us',
      chatId: 'group@g.us',
      actorWid: '219606660714619:42@lid',
      fromMe: true,
      messageType: 'chat',
      text: 'assistant answer',
      source: 'plugin_action_send',
      runId: null,
      messageTimestamp: new Date('2026-07-29T00:45:09.000Z'),
      createdAt: new Date('2026-07-29T00:45:09.100Z'),
      expiresAt: new Date('2026-08-05T00:45:09.000Z')
    });
    const store = new PrismaAssistantThreadStore({
      assistantThreadMessage: { findFirst }
    } as never, 'account-1', 'runtime-1');

    const record = await store.get('group@g.us', 'true_group@g.us_3EB0BOT_219606660714619@lid');

    expect(record).toMatchObject({
      role: 'assistant',
      waMsgId: 'true_group@g.us_3EB0BOT_219606660714619:42@lid',
      replyToMessageId: 'false_group@g.us_3EB0USER_admin@c.us'
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        chatId: 'group@g.us',
        OR: [
          {
            providerMessageId: {
              in: [
                'true_group@g.us_3EB0BOT_219606660714619@lid',
                'true_group@g.us_3EB0BOT'
              ]
            }
          },
          { providerMessageId: { startsWith: 'true_group@g.us_3EB0BOT_' } }
        ],
        expiresAt: { gt: expect.any(Date) }
      }
    });
  });
});
