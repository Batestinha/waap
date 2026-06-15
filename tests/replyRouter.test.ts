import { describe, expect, it, vi } from 'vitest';
import { PollSelectionRule } from '@prisma/client';
import type { DecisionPollLock, DecisionPollManager } from '../src/platform/decisionPolls/decisionPollManager';
import type { CommandRouter } from '../src/adminBot/router/commandRouter';
import { routeReplyOrCommand } from '../src/adminBot/router/replyRouter';
import { MockTransportAdapter, type ChatContext, type NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('routeReplyOrCommand decision poll replies', () => {
  it('accepts unquoted decision poll replies in private chats', async () => {
    const transport = new MockTransportAdapter();
    const lock = decisionPollLock();
    const observePlainReply = vi.fn().mockResolvedValue({ handled: true, locked: true, lock });
    const onDecisionPollLock = vi.fn();
    const commandRouter = commandRouterStub();

    await routeReplyOrCommand({
      message: message({ body: '1', context: 'private', chatId: 'owner@c.us', senderWid: 'owner@c.us' }),
      commandRouter,
      decisionPolls: { observePlainReply } as unknown as DecisionPollManager,
      onDecisionPollLock,
      transport
    });

    expect(observePlainReply).toHaveBeenCalledWith({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '1',
      fromMe: false,
      transport
    });
    expect(onDecisionPollLock).toHaveBeenCalledWith(lock);
    expect(commandRouter.route).not.toHaveBeenCalled();
  });

  it('accepts quoted decision poll replies in private chats', async () => {
    const transport = new MockTransportAdapter();
    const lock = decisionPollLock();
    const observeQuotedReply = vi.fn().mockResolvedValue({ handled: true, locked: true, lock });
    const observePlainReply = vi.fn();
    const onDecisionPollLock = vi.fn();

    await routeReplyOrCommand({
      message: message({
        body: '1',
        context: 'private',
        chatId: 'owner@c.us',
        senderWid: 'owner@c.us',
        quotedMsgId: 'question-message'
      }),
      commandRouter: commandRouterStub(),
      decisionPolls: { observeQuotedReply, observePlainReply } as unknown as DecisionPollManager,
      onDecisionPollLock,
      transport
    });

    expect(observeQuotedReply).toHaveBeenCalledWith({
      quotedMessageId: 'question-message',
      voterWid: 'owner@c.us',
      body: '1',
      fromMe: false,
      transport
    });
    expect(observePlainReply).not.toHaveBeenCalled();
    expect(onDecisionPollLock).toHaveBeenCalledWith(lock);
  });

  it('requires quoted decision poll replies in group chats', async () => {
    const observePlainReply = vi.fn();
    const commandRouter = commandRouterStub();

    await routeReplyOrCommand({
      message: message({ body: '1', context: 'group', chatId: 'group@g.us', senderWid: 'owner@c.us' }),
      commandRouter,
      decisionPolls: { observePlainReply } as unknown as DecisionPollManager,
      transport: new MockTransportAdapter()
    });

    expect(observePlainReply).not.toHaveBeenCalled();
    expect(commandRouter.route).not.toHaveBeenCalled();
  });

  it('still accepts quoted decision poll replies in group chats', async () => {
    const transport = new MockTransportAdapter();
    const lock = decisionPollLock();
    const observeQuotedReply = vi.fn().mockResolvedValue({ handled: true, locked: true, lock });
    const observePlainReply = vi.fn();
    const onDecisionPollLock = vi.fn();

    await routeReplyOrCommand({
      message: message({
        body: '1',
        context: 'group',
        chatId: 'group@g.us',
        senderWid: 'owner@c.us',
        quotedMsgId: 'entries-message'
      }),
      commandRouter: commandRouterStub(),
      decisionPolls: { observeQuotedReply, observePlainReply } as unknown as DecisionPollManager,
      onDecisionPollLock,
      transport
    });

    expect(observeQuotedReply).toHaveBeenCalledWith({
      quotedMessageId: 'entries-message',
      voterWid: 'owner@c.us',
      body: '1',
      fromMe: false,
      transport
    });
    expect(observePlainReply).not.toHaveBeenCalled();
    expect(onDecisionPollLock).toHaveBeenCalledWith(lock);
  });
});

function commandRouterStub(): CommandRouter {
  return { route: vi.fn() } as unknown as CommandRouter;
}

function decisionPollLock(): DecisionPollLock {
  return {
    decisionPollId: 'decision-poll-1',
    purpose: 'test.decision',
    voterWid: 'owner@c.us',
    selectedOptions: [{ id: 'approve', label: 'Approve', number: 1 }],
    selectionRule: PollSelectionRule.SINGLE
  };
}

function message(input: {
  body: string;
  context: ChatContext;
  chatId: string;
  senderWid: string;
  quotedMsgId?: string | undefined;
}): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: input.chatId,
    authorWid: input.senderWid,
    senderWid: input.senderWid,
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: input.body,
    hasMedia: false,
    links: [],
    quotedMsgId: input.quotedMsgId,
    mentionedWids: [],
    context: input.context
  };
}
