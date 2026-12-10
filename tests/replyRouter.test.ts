import { describe, expect, it, vi } from 'vitest';
import { OutboxDeliveryClass, PollSelectionRule } from '@prisma/client';
import type { FlowPromptLock } from '../src/adminBot/flows/flowEngine';
import type { CommandRouter } from '../src/adminBot/router/commandRouter';
import { routeReplyOrCommand } from '../src/adminBot/router/replyRouter';
import { MockTransportAdapter, type ChatContext, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('routeReplyOrCommand with another bot in the group', () => {
  const command = { body: '/event new', context: 'group' as const, chatId: 'group@g.us', senderWid: 'member@c.us' };

  it('leaves a group command to the bot that manages the group', async () => {
    const commandRouter = commandRouterStub();
    const leaveCommandToAnotherBot = vi.fn().mockResolvedValue(true);
    await routeReplyOrCommand({ message: message(command), commandRouter, transport: new MockTransportAdapter(), leaveCommandToAnotherBot });
    expect(leaveCommandToAnotherBot).toHaveBeenCalledOnce();
    expect(commandRouter.route).not.toHaveBeenCalled();
  });

  it('never asks about a private command', async () => {
    const leaveCommandToAnotherBot = vi.fn().mockResolvedValue(true);
    const commandRouter = commandRouterStub();
    await routeReplyOrCommand({
      message: message({ ...command, context: 'private', chatId: 'member@c.us' }), commandRouter, transport: new MockTransportAdapter(), leaveCommandToAnotherBot
    }).catch(() => undefined);
    expect(leaveCommandToAnotherBot).not.toHaveBeenCalled();
    expect(commandRouter.route).toHaveBeenCalledOnce();
  });
});

describe('routeReplyOrCommand flow prompt replies', () => {
  it('passes fresh private text with both timestamps to the continuation consent check', async () => {
    const invitationResponse = message({ body: '/continue token', context: 'private', chatId: 'owner@c.us', senderWid: 'owner@c.us' });
    const receivedAt = new Date(+invitationResponse.timestamp + 100);
    const commandRouter = commandRouterStub();
    const answerContinuation = vi.fn().mockResolvedValue(true);
    const options = { receivedAt, commandRouter, transport: new MockTransportAdapter(), answerContinuation };
    await routeReplyOrCommand({ ...options, message: invitationResponse });
    await routeReplyOrCommand({ ...options, message: { ...invitationResponse, isHistoryMessage: true } });
    await routeReplyOrCommand({ ...options, message: { ...invitationResponse, isForwarded: true } });
    await routeReplyOrCommand({ ...options, message: { ...invitationResponse, replyTo: { messageId: 'other' } } });
    expect(answerContinuation).toHaveBeenCalledExactlyOnceWith(
      invitationResponse.body, 'identity:owner@c.us', invitationResponse.chatId, receivedAt, invitationResponse.timestamp
    );
  });

  it('accepts unquoted flow prompt replies in private chats', async () => {
    const transport = new MockTransportAdapter();
    const lock = flowPromptLock();
    const observePlainReply = vi.fn().mockResolvedValue({ handled: true, locked: true, lock });
    const dispatchPromptLock = vi.fn();
    const commandRouter = commandRouterStub();

    await routeReplyOrCommand({
      message: message({ body: '1', context: 'private', chatId: 'owner@c.us', senderWid: 'owner@c.us' }),
      commandRouter,
      flowLookup: flowLookup({ observePlainReply, dispatchPromptLock }),
      transport
    });

    expect(observePlainReply).toHaveBeenCalledWith({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '1',
      incoming: expect.objectContaining({ id: 'message-1', context: 'private' }),
      fromMe: false,
      transport
    });
    expect(dispatchPromptLock).toHaveBeenCalledWith(lock, transport);
    expect(commandRouter.route).not.toHaveBeenCalled();
  });

  it('matches private text only against prompts that were open when the platform received it', async () => {
    const observePlainReply = vi.fn().mockResolvedValue({ handled: false });
    const receivedAt = new Date('2026-06-10T00:00:00.000Z');
    await routeReplyOrCommand({
      message: message({ body: 'Plan the club day', context: 'private', chatId: 'owner@c.us', senderWid: 'owner@c.us' }),
      commandRouter: commandRouterStub(),
      flowLookup: flowLookup({ observePlainReply }),
      transport: new MockTransportAdapter(),
      receivedAt
    });
    expect(observePlainReply).toHaveBeenCalledWith(expect.objectContaining({ promptsCreatedBefore: receivedAt }));
  });

  it('accepts quoted flow prompt replies in private chats', async () => {
    const transport = new MockTransportAdapter();
    const lock = flowPromptLock();
    const observeQuotedReply = vi.fn().mockResolvedValue({ handled: true, locked: true, lock });
    const observePlainReply = vi.fn();
    const dispatchPromptLock = vi.fn();
    const textFallback = vi.fn().mockResolvedValue(true);

    await routeReplyOrCommand({
      message: message({
        body: '1',
        context: 'private',
        chatId: 'owner@c.us',
        senderWid: 'owner@c.us',
        replyToMessageId: 'question-message'
      }),
      commandRouter: commandRouterStub(),
      flowLookup: flowLookup({ observeQuotedReply, observePlainReply, dispatchPromptLock }),
      transport,
      textFallback
    });

    expect(observeQuotedReply).toHaveBeenCalledWith({
      quotedMessageId: 'question-message',
      voterWid: 'owner@c.us',
      body: '1',
      incoming: expect.objectContaining({ replyTo: { messageId: 'question-message' } }),
      fromMe: false,
      transport
    });
    expect(observePlainReply).not.toHaveBeenCalled();
    expect(dispatchPromptLock).toHaveBeenCalledWith(lock, transport);
    expect(textFallback).not.toHaveBeenCalled();
  });

  it('requires quoted flow prompt replies in group chats', async () => {
    const observePlainReply = vi.fn();
    const commandRouter = commandRouterStub();

    await routeReplyOrCommand({
      message: message({ body: '1', context: 'group', chatId: 'group@g.us', senderWid: 'owner@c.us' }),
      commandRouter,
      flowLookup: flowLookup({ observePlainReply }),
      transport: new MockTransportAdapter()
    });

    expect(observePlainReply).not.toHaveBeenCalled();
    expect(commandRouter.route).not.toHaveBeenCalled();
  });

  it('still accepts quoted flow prompt replies in group chats', async () => {
    const transport = new MockTransportAdapter();
    const lock = flowPromptLock();
    const observeQuotedReply = vi.fn().mockResolvedValue({ handled: true, locked: true, lock });
    const observePlainReply = vi.fn();
    const dispatchPromptLock = vi.fn();

    await routeReplyOrCommand({
      message: message({
        body: '1',
        context: 'group',
        chatId: 'group@g.us',
        senderWid: 'owner@c.us',
        replyToMessageId: 'entries-message'
      }),
      commandRouter: commandRouterStub(),
      flowLookup: flowLookup({ observeQuotedReply, observePlainReply, dispatchPromptLock }),
      transport
    });

    expect(observeQuotedReply).toHaveBeenCalledWith({
      quotedMessageId: 'entries-message',
      voterWid: 'owner@c.us',
      body: '1',
      incoming: expect.objectContaining({ replyTo: { messageId: 'entries-message' } }),
      fromMe: false,
      transport
    });
    expect(observePlainReply).not.toHaveBeenCalled();
    expect(dispatchPromptLock).toHaveBeenCalledWith(lock, transport);
  });

  it('routes a quoted cancellation control to the active flow when prompt observation passes it through', async () => {
    const transport = new MockTransportAdapter();
    const observeQuotedReply = vi.fn().mockResolvedValue({ handled: false });
    const handleFlowInput = vi.fn();

    await routeReplyOrCommand({
      message: message({
        body: '/cancel',
        context: 'group',
        chatId: 'group@g.us',
        senderWid: 'owner@c.us',
        replyToMessageId: 'entries-message'
      }),
      commandRouter: commandRouterStub(),
      flowLookup: flowLookup({
        observeQuotedReply,
        hasActiveFlow: vi.fn().mockResolvedValue(true),
        handleFlowInput
      }),
      transport
    });

    expect(observeQuotedReply).toHaveBeenCalledWith(expect.objectContaining({
      body: '/cancel',
      quotedMessageId: 'entries-message'
    }));
    expect(handleFlowInput).toHaveBeenCalledWith(expect.objectContaining({
      body: '/cancel',
      chatId: 'group@g.us'
    }), '/cancel', expect.objectContaining({
      actor: expect.objectContaining({ wid: 'owner@c.us' })
    }));
  });

  it('runs text fallback only after private text is not handled as a flow reply', async () => {
    const textFallback = vi.fn().mockResolvedValue(true);
    const commandRouter = commandRouterStub();

    await routeReplyOrCommand({
      message: message({ body: 'hello bot', context: 'private', chatId: 'owner@c.us', senderWid: 'owner@c.us' }),
      commandRouter,
      flowLookup: flowLookup({ observePlainReply: vi.fn().mockResolvedValue({ handled: false }) }),
      transport: new MockTransportAdapter(),
      textFallback
    });

    expect(textFallback).toHaveBeenCalledWith(expect.objectContaining({
      text: 'hello bot',
      message: expect.objectContaining({ context: 'private' }),
      actor: expect.objectContaining({ wid: 'owner@c.us' })
    }));
    expect(commandRouter.route).not.toHaveBeenCalled();
  });

  it('does not run text fallback for slash commands or active flow input', async () => {
    const textFallback = vi.fn();
    const handleFlowInput = vi.fn();

    await routeReplyOrCommand({
      message: message({ body: '/help', context: 'private', chatId: 'owner@c.us', senderWid: 'owner@c.us' }),
      commandRouter: commandRouterStub(),
      flowLookup: flowLookup({}),
      transport: new MockTransportAdapter(),
      textFallback
    });
    await routeReplyOrCommand({
      message: message({ body: 'yes', context: 'private', chatId: 'owner@c.us', senderWid: 'owner@c.us' }),
      commandRouter: commandRouterStub(),
      flowLookup: flowLookup({ hasActiveFlow: vi.fn().mockResolvedValue(true), handleFlowInput }),
      transport: new MockTransportAdapter(),
      textFallback
    });

    expect(textFallback).not.toHaveBeenCalled();
    expect(handleFlowInput).toHaveBeenCalledWith(expect.objectContaining({
      body: 'yes',
      chatId: 'owner@c.us'
    }), 'yes', expect.objectContaining({
      actor: expect.objectContaining({ wid: 'owner@c.us' })
    }));
  });

  it('starts private managed target selection instead of dispatching a denial', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const commandRouter = {
      resolveActor: vi.fn(async (input: NormalizedMessage) =>
        testMessageActor(input.senderWid, [input.senderWid], { fromMe: input.fromMe })
      ),
      route: vi.fn().mockResolvedValue({
        handled: true,
        response: { kind: 'none' },
        metadata: { conversation: 'same_chat' },
        privateManagedTargetSelection: {
          choices: [
            { id: 'community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
            { id: 'community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
          ]
        }
      })
    } as unknown as CommandRouter;

    await routeReplyOrCommand({
      message: message({
        body: '/event',
        context: 'private',
        chatId: 'owner@c.us',
        senderWid: 'owner@c.us'
      }),
      commandRouter,
      flowLookup: flowLookup({}),
      flowTranslator: async () => (key) => key,
      privateManagedTargetFlow: { start },
      transport: new MockTransportAdapter()
    });

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.objectContaining({ body: '/event' }),
      actor: expect.objectContaining({ wid: 'owner@c.us' }),
      command: expect.objectContaining({ namespace: 'event' }),
      selection: {
        choices: [
          { id: 'community-a@g.us', label: 'Community A', scopeId: 'scope-a' },
          { id: 'community-b@g.us', label: 'Community B', scopeId: 'scope-b' }
        ]
      }
    }));
  });

  it('marks plugin actions executed synchronously by a command as interactive', async () => {
    const executeMany = vi.fn().mockResolvedValue(undefined);
    const commandRouter = {
      resolveActor: vi.fn(async (input: NormalizedMessage) => testMessageActor(input.senderWid)),
      route: vi.fn().mockResolvedValue({
        handled: true,
        response: { kind: 'none' },
        metadata: { conversation: 'same_chat', pluginId: 'test.plugin' },
        scopeId: 'scope-1',
        pluginActions: [{ type: 'message.sendText', chatId: 'owner@c.us', text: 'done' }]
      })
    } as unknown as CommandRouter;

    await routeReplyOrCommand({
      message: message({
        body: '/test',
        context: 'private',
        chatId: 'owner@c.us',
        senderWid: 'owner@c.us'
      }),
      commandRouter,
      flowLookup: flowLookup({}),
      transport: new MockTransportAdapter(),
      pluginActionExecutor: { executeMany } as never,
      pluginManifests: [{ pluginId: 'test.plugin' }] as never
    });

    expect(executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'test.plugin',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      actions: [{ type: 'message.sendText', chatId: 'owner@c.us', text: 'done' }]
    }));
  });
});

function commandRouterStub(): CommandRouter {
  return {
    resolveActor: vi.fn(async (input: NormalizedMessage) =>
      testMessageActor(input.senderWid, [input.senderWid], { fromMe: input.fromMe })
    ),
    route: vi.fn().mockResolvedValue({
      handled: true,
      response: { kind: 'none' },
      metadata: { conversation: 'same_chat' }
    })
  } as unknown as CommandRouter;
}

function flowLookup(overrides: Record<string, unknown>) {
  return {
    hasActiveFlow: vi.fn().mockResolvedValue(false),
    handleFlowInput: vi.fn(),
    observeQuotedReply: vi.fn().mockResolvedValue({ handled: false }),
    observePlainReply: vi.fn().mockResolvedValue({ handled: false }),
    dispatchPromptLock: vi.fn(),
    ...overrides
  } as never;
}

function flowPromptLock(): FlowPromptLock {
  return {
    flowPromptId: 'flow-prompt-1',
    purpose: 'test.decision',
    voterIdentityId: 'identity:owner@c.us',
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
  replyToMessageId?: string | undefined;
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
    ...(input.replyToMessageId ? { replyTo: { messageId: input.replyToMessageId } } : {}),
    mentions: [],
    context: input.context
  };
}
