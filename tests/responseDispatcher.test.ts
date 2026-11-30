import { OutboxDeliveryClass } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { dispatchCommandResponse, type CommandResponse } from '../src/adminBot/router/responseDispatcher';
import { resolveCommandMetadata } from '../src/adminBot/router/commandMetadata';
import type { OutboxService } from '../src/platform/outbox/outboxService';
import type { BotJobQueue } from '../src/platform/jobs/queue';
import { testMessageActor } from './identityAddressTestDouble';
import { currentBotSendOrigin } from '../src/platform/delivery/sendOrigin';
import { CommandConversationService } from '../src/adminBot/router/commandConversation';
import type { CommandConversationContext } from '../packages/plugin-sdk/src/command-interaction';
import type { TranslateFn } from '../src/platform/i18n';
import { commandConversationDatabase } from './support/commandConversationDatabase';

describe('dispatchCommandResponse', () => {
  it('announces a declared private handoff in the group once, then replies privately without a group fallback', async () => {
    const transport = new MockTransportAdapter();
    const conversations = new CommandConversationService(commandConversationDatabase());
    const conversation: CommandConversationContext = {
      id: 'conversation-1', runtimeBindingId: 'runtime', actorIdentityId: 'identity-user',
      originChatId: 'group@g.us', originContext: 'group', originMessageId: 'message-1',
      requesterChatId: 'user@c.us', requesterMentionWid: 'user@c.us',
      policy: { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' }
    };
    const dispatch = (text: string, audience?: 'invoking_chat') => dispatchCommandResponse({
      message: normalizedMessage({ chatId: 'group@g.us', context: 'group' }),
      metadata: resolveCommandMetadata({ plane: 'group_operation', interaction: 'group_same_chat', mutation: 'none', pluginId: 'test.plugin' }),
      response: { kind: 'text', text, ...(audience ? { audience } : {}) },
      transport, commandConversation: conversation, conversations, t: ((key: string) => key) as TranslateFn
    });

    await dispatch('Private details');
    await dispatch('More private details');
    await dispatch('Shared summary', 'invoking_chat');

    expect(transport.sentMessages.map(item => [item.chatId, (item.payload as { text?: string }).text])).toEqual([
      ['group@g.us', 'core.conversation.continuePrivate'],
      ['user@c.us', 'Private details'],
      ['user@c.us', 'More private details'],
      ['group@g.us', 'Shared summary']
    ]);
    expect(transport.sentMessages.every(item => !(item.payload as { privateDeliveryFallback?: unknown }).privateDeliveryFallback)).toBe(true);
  });

  it('writes the private-handoff notice in the requester\'s language', async () => {
    const transport = new MockTransportAdapter();
    const conversations = new CommandConversationService(commandConversationDatabase());
    const noticeTranslator = vi.fn(async () => ((key: string) => `pt-PT:${key}`) as TranslateFn);
    await dispatchCommandResponse({
      message: normalizedMessage({ chatId: 'group@g.us', context: 'group' }),
      metadata: resolveCommandMetadata({ plane: 'group_operation', interaction: 'group_same_chat', mutation: 'none', pluginId: 'test.plugin' }),
      response: { kind: 'text', text: 'Could not start' },
      transport, conversations, noticeTranslator,
      commandConversation: {
        id: 'conversation-2', runtimeBindingId: 'runtime', actorIdentityId: 'identity-user',
        originChatId: 'group@g.us', originContext: 'group', originMessageId: 'message-2',
        requesterChatId: 'user@c.us', requesterMentionWid: 'user@c.us',
        policy: { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' }
      }
    });
    expect(noticeTranslator).toHaveBeenCalledWith('identity-user');
    expect(transport.sentMessages.map(item => [item.chatId, (item.payload as { text?: string }).text])).toEqual([
      ['group@g.us', 'pt-PT:core.conversation.continuePrivate'],
      ['user@c.us', 'Could not start']
    ]);
  });

  it('leaves an undeclared group command on its profile, with its private fallback', async () => {
    const transport = new MockTransportAdapter();
    await dispatchCommandResponse({
      message: normalizedMessage({ chatId: 'group@g.us', context: 'group' }),
      actor: testMessageActor('user@c.us'),
      metadata: resolveCommandMetadata({ plane: 'group_operation', interaction: 'group_private_continuation', mutation: 'none', pluginId: 'test.plugin' }),
      response: { kind: 'text', text: 'Private details' },
      transport
    });
    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]?.chatId).not.toBe('group@g.us');
  });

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
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payload: { kind: 'text', text: 'Queued reply' }
    });
    expect(add).not.toHaveBeenCalled();
    expect(transport.sentMessages).toHaveLength(0);
  });

  it('queues a plugin command reply as that plugin\u2019s answer to the command and a core reply without an origin', async () => {
    const origins: unknown[] = [];
    const enqueue = vi.fn<OutboxService['enqueue']>(async () => { origins.push(currentBotSendOrigin()); return 'outbox-1'; });
    const dispatch = (pluginId?: string) => dispatchCommandResponse({
      message: normalizedMessage(),
      metadata: resolveCommandMetadata({ plane: 'system', interaction: 'private_same_chat', mutation: 'none', ...(pluginId ? { pluginId } : {}) }),
      response: { kind: 'text', text: 'Reply' },
      transport: new MockTransportAdapter(),
      outbox: { enqueue } as unknown as OutboxService
    });

    await dispatch('official.weather');
    await dispatch();

    expect(origins).toEqual([{ kind: 'plugin', pluginId: 'official.weather', triggerMessageId: normalizedMessage().id }, undefined]);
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

  it('enqueues multi-part command output in declared order within the interactive class', async () => {
    const enqueue = vi.fn<OutboxService['enqueue']>(async () => 'outbox-1');

    await dispatchCommandResponse({
      message: normalizedMessage(),
      metadata: resolveCommandMetadata({ plane: 'system', interaction: 'private_same_chat', mutation: 'none' }),
      response: {
        kind: 'multi',
        responses: [
          { kind: 'text', text: 'first' },
          { kind: 'text', text: 'second' }
        ]
      },
      transport: new MockTransportAdapter(),
      outbox: { enqueue } as unknown as OutboxService
    });

    expect(enqueue.mock.calls.map(([input]) => ({
      dedupeKey: input.dedupeKey,
      text: input.payload.kind === 'text' ? input.payload.text : '',
      deliveryClass: input.deliveryClass
    }))).toEqual([
      {
        dedupeKey: 'command-response:message-1:user@c.us:0:text',
        text: 'first',
        deliveryClass: OutboxDeliveryClass.INTERACTIVE
      },
      {
        dedupeKey: 'command-response:message-1:user@c.us:1:text',
        text: 'second',
        deliveryClass: OutboxDeliveryClass.INTERACTIVE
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
      payload: {
        kind: 'text',
        text: 'Queued quote',
        quotePolicy: { mode: 'optional', messageId: 'quoted-1', reason: 'explicit-command-response' },
        quotedMessageId: 'quoted-1'
      }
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
        options: {
          quotePolicy: { mode: 'optional', messageId: 'quoted-2', reason: 'explicit-command-response' },
          quotedMessageId: 'quoted-2'
        }
      }
    });
  });

  it('quotes group command responses sent back to the same group', async () => {
    const transport = new MockTransportAdapter();
    const enqueue = vi.fn<OutboxService['enqueue']>(async () => 'outbox-1');
    const groupMessage = normalizedMessage({
      chatId: 'group@g.us',
      senderWid: 'user@c.us',
      authorWid: 'user@c.us',
      context: 'group'
    });

    await dispatchCommandResponse({
      message: groupMessage,
      metadata: resolveCommandMetadata({ plane: 'group_operation', interaction: 'group_same_chat', mutation: 'none' }),
      response: { kind: 'text', text: 'Queued group reply' },
      transport,
      outbox: { enqueue } as unknown as OutboxService
    });

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      payload: {
        kind: 'text',
        text: 'Queued group reply',
        quotePolicy: {
          mode: 'required',
          messageId: 'message-1',
          sourceChatId: 'group@g.us',
          reason: 'same-group-command-response'
        },
        quotedMessageId: 'message-1'
      }
    }));

    await dispatchCommandResponse({
      message: groupMessage,
      metadata: resolveCommandMetadata({ plane: 'group_operation', interaction: 'group_same_chat', mutation: 'none' }),
      response: { kind: 'text', text: 'Direct group reply' },
      transport
    });

    expect(transport.sentMessages.at(-1)).toMatchObject({
      chatId: 'group@g.us',
      kind: 'text',
      payload: {
        text: 'Direct group reply',
        options: {
          quotePolicy: {
            mode: 'required',
            messageId: 'message-1',
            sourceChatId: 'group@g.us',
            reason: 'same-group-command-response'
          },
          quotedMessageId: 'message-1'
        }
      }
    });
  });

  it('quotes the member message an assistant-run command answers, not its synthetic id', async () => {
    const origins: unknown[] = [];
    const enqueue = vi.fn<OutboxService['enqueue']>(async () => { origins.push(currentBotSendOrigin()); return 'outbox-1'; });
    const sourceId = 'false_group@g.us_3EB0DFC36DED5152635961_member@lid';
    const delegatedMessage = normalizedMessage({
      id: `${sourceId}:assistant-command:event:list`,
      chatId: 'group@g.us',
      senderWid: 'member@lid',
      authorWid: 'member@lid',
      context: 'group'
    });

    await dispatchCommandResponse({
      message: delegatedMessage,
      sourceMessageId: sourceId,
      metadata: resolveCommandMetadata({
        plane: 'group_operation', interaction: 'group_same_chat', mutation: 'none', pluginId: 'official.community-events'
      }),
      response: { kind: 'text', text: 'Events (1)' },
      transport: new MockTransportAdapter(),
      outbox: { enqueue } as unknown as OutboxService
    });

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      // Still one dedupe key per delegated command.
      dedupeKey: `command-response:${sourceId}:assistant-command:event:list:group@g.us:0:text`,
      chatId: 'group@g.us',
      payload: expect.objectContaining({
        quotePolicy: { mode: 'required', messageId: sourceId, sourceChatId: 'group@g.us', reason: 'same-group-command-response' },
        quotedMessageId: sourceId
      })
    }));
    expect(origins).toEqual([{ kind: 'plugin', pluginId: 'official.community-events', triggerMessageId: sourceId }]);
  });

  it('does not default a quote for private or cross-chat group responses', async () => {
    const transport = new MockTransportAdapter();

    await dispatchCommandResponse({
      message: normalizedMessage({
        chatId: 'source@g.us',
        senderWid: 'user@c.us',
        authorWid: 'user@c.us',
        context: 'group'
      }),
      metadata: resolveCommandMetadata({ plane: 'group_operation', interaction: 'group_same_chat', mutation: 'none' }),
      response: { kind: 'text', text: 'Different group', chatId: 'target@g.us' },
      transport
    });

    expect(transport.sentMessages.at(-1)).toMatchObject({
      chatId: 'target@g.us',
      kind: 'text',
      payload: {
        text: 'Different group'
      }
    });
    expect(transport.sentMessages.at(-1)?.payload).not.toHaveProperty('options.quotedMessageId');
  });

  it('adds private delivery fallback metadata for group-to-private replies', async () => {
    const transport = new MockTransportAdapter();
    const enqueue = vi.fn<OutboxService['enqueue']>(async () => 'outbox-1');

    await dispatchCommandResponse({
      message: normalizedMessage({
        chatId: 'group@g.us',
        senderWid: '118000720031768@lid',
        authorWid: '118000720031768@lid',
        context: 'group'
      }),
      actor: testMessageActor(
        '118000720031768@lid',
        ['118000720031768@lid', '351900000001@c.us'],
        { deliveryChatId: '118000720031768@lid' }
      ),
      metadata: resolveCommandMetadata({ plane: 'group_operation', interaction: 'group_private_continuation', mutation: 'none' }),
      response: { kind: 'text', text: 'Started.' },
      transport,
      outbox: { enqueue } as unknown as OutboxService
    });

    expect(enqueue).toHaveBeenCalledWith({
      dedupeKey: 'command-response:message-1:118000720031768@lid:0:text',
      chatId: '118000720031768@lid',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payload: {
        kind: 'text',
        text: 'Started.',
        privateDeliveryFallback: {
          chatId: 'group@g.us',
          mentionedWids: ['351900000001@c.us'],
          quotePolicy: {
            mode: 'required',
            messageId: 'message-1',
            sourceChatId: 'group@g.us',
            reason: 'group-private-delivery-fallback'
          },
          quotedMessageId: 'message-1'
        }
      }
    });
  });

  it('can suppress group fallback for caller-specific private content', async () => {
    const enqueue = vi.fn<OutboxService['enqueue']>(async () => 'outbox-1');

    await dispatchCommandResponse({
      message: normalizedMessage({
        chatId: 'group@g.us',
        senderWid: 'user@c.us',
        authorWid: 'user@c.us',
        context: 'group'
      }),
      actor: testMessageActor('user@c.us'),
      metadata: resolveCommandMetadata({
        plane: 'group_operation',
        interaction: 'group_private_continuation',
        mutation: 'none'
      }),
      response: {
        kind: 'text',
        text: 'Caller-specific help.',
        disablePrivateDeliveryFallback: true
      },
      transport: new MockTransportAdapter(),
      outbox: { enqueue } as unknown as OutboxService
    });

    expect(enqueue).toHaveBeenCalledWith({
      dedupeKey: 'command-response:message-1:user@c.us:0:text',
      chatId: 'user@c.us',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payload: {
        kind: 'text',
        text: 'Caller-specific help.'
      }
    });
  });
});

function normalizedMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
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
    mentions: [],
    context: 'private',
    ...overrides
  };
}
