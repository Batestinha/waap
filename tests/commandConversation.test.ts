import { describe, expect, it, vi } from 'vitest';
import { commandConversationDatabase as database } from './support/commandConversationDatabase';
import { CommandConversationService, conversationAudienceChat } from '../src/adminBot/router/commandConversation';
import { effectiveInteractionPolicy, resolveCommandMetadata, type CommandConversationContext, type CommandInteractionPolicy } from '../packages/plugin-sdk/src/command-metadata';
import type { TransportAdapter } from '../src/platform/transport/transportTypes';
import { commandConversationExecution } from '../src/adminBot/router/commandConversation';
import { commandConversationTransport } from '../src/adminBot/router/commandConversationTransport';
import { enqueuePluginJob } from '../src/platform/jobs/queue';
import { processBotJob } from '../src/platform/jobs/botJobProcessor';

const policy: CommandInteractionPolicy = { kind: 'brief', conversationAudience: 'requester', resultAudience: 'invoking_chat' };
const context: CommandConversationContext = {
  id: 'conversation', runtimeBindingId: 'runtime', actorIdentityId: 'alice',
  originChatId: 'origin@g.us', originContext: 'group', originMessageId: 'invocation',
  targetGroupWid: 'target@g.us', requesterChatId: 'alice@lid', requesterMentionWid: 'alice@lid', policy
};


const t = () => 'Continue in PM';

describe('command interaction policy', () => {
  it('keeps undeclared plugin commands on their profile and validates a declared policy', () => {
    const legacy = resolveCommandMetadata({ pluginId: 'test.plugin', plane: 'group_operation', mutation: 'none', interaction: 'group_same_chat' });
    expect(legacy.interactionPolicy).toBeUndefined();
    expect(effectiveInteractionPolicy(legacy)).toEqual({ kind: 'guided', conversationAudience: 'invoking_chat', resultAudience: 'invoking_chat' });
    expect(effectiveInteractionPolicy(resolveCommandMetadata({ plane: 'group_operation', mutation: 'none', interaction: 'group_private_continuation' })))
      .toEqual({ kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' });
    expect(effectiveInteractionPolicy(resolveCommandMetadata({ plane: 'group_operation', mutation: 'none', interaction: 'group_ack_private_continuation' })))
      .toEqual({ kind: 'guided', conversationAudience: 'requester', resultAudience: 'invoking_chat' });
    expect(effectiveInteractionPolicy(resolveCommandMetadata({ plane: 'group_operation', mutation: 'none', interaction: 'silent' })).kind).toBe('immediate');
    const declared = resolveCommandMetadata({ pluginId: 'test.plugin', plane: 'group_operation', mutation: 'none', invocation: 'either', interactionPolicy: policy });
    expect(effectiveInteractionPolicy(declared)).toBe(policy);
    expect(() => resolveCommandMetadata({ pluginId: 'test.plugin', plane: 'group_operation', mutation: 'none',
      interactionPolicy: { ...policy, kind: 'long' } as unknown as CommandInteractionPolicy })).toThrow();
  });

  it('spends at most two group rounds across child flows, retries and service restarts', async () => {
    const db = database();
    const first = new CommandConversationService(db);
    expect(await first.question(context, 'scope-choice')).toBe(context.originChatId);
    expect(await first.question(context, 'scope-choice')).toBe(context.originChatId);
    const restarted = new CommandConversationService(db);
    const restored = (await restarted.load(context.id, context.runtimeBindingId))!;
    expect(await restarted.question(restored, 'place-choice')).toBe(context.originChatId);
    expect(await restarted.question(restored, 'third-question')).toBe(context.requesterChatId);
    expect(await restarted.question(restored, 'fourth-question')).toBe(context.requesterChatId);
    expect(await restarted.question(restored, 'scope-choice')).toBe(context.originChatId);
    expect(await restarted.load(context.id, 'different-runtime')).toBeUndefined();
  });

  it('moves personal guided flows immediately but keeps genuinely shared guided discussion in the group', async () => {
    for (const [audience, expected] of [['requester', context.requesterChatId], ['invoking_chat', context.originChatId], ['target_group', context.targetGroupWid]] as const) {
      const service = new CommandConversationService(database());
      expect(await service.question({ ...context, policy: { ...policy, kind: 'guided', conversationAudience: audience } }, 'first')).toBe(expected);
    }
  });

  it('keeps final audience independent of the private conversation', () => {
    expect(conversationAudienceChat(context, 'requester')).toBe('alice@lid');
    expect(conversationAudienceChat(context, 'invoking_chat')).toBe('origin@g.us');
    expect(conversationAudienceChat(context, 'target_group')).toBe('target@g.us');
    expect(() => conversationAudienceChat({ ...context, targetGroupWid: undefined }, 'target_group')).toThrow();
  });

  it('updates classification only when values change, regardless of JSONB key order', async () => {
    const db = database();
    const service = new CommandConversationService(db);
    await service.ensure(context);
    await db.commandConversation.update({ where: { id: context.id }, data: { policyJson: {
      resultAudience: policy.resultAudience, kind: policy.kind, conversationAudience: policy.conversationAudience
    } } });
    vi.mocked(db.commandConversation.update).mockClear();
    await service.classify(context);
    expect(db.commandConversation.update).not.toHaveBeenCalled();
    await service.classify({ ...context, policy: { ...policy, kind: 'guided' } });
    expect(db.commandConversation.update).toHaveBeenCalledOnce();
  });

  it('awaits group acceptance before permitting PM, and remembers the notice across restarts', async () => {
    const db = database();
    const service = new CommandConversationService(db);
    let accept!: () => void;
    const sendText = vi.fn((_chatId: string, _text: string, _options?: unknown) => new Promise<void>(resolve => { accept = resolve; }));
    const transport = { sendText } as unknown as TransportAdapter;
    let pmAllowed = false;
    const delivery = service.beforePrivateDelivery(context, context.requesterChatId, transport, t).then(() => { pmAllowed = true; });
    await vi.waitFor(() => expect(sendText).toHaveBeenCalledOnce());
    expect(pmAllowed).toBe(false);
    expect(sendText.mock.calls[0]?.[0]).toBe(context.originChatId);
    accept(); await delivery;
    await new CommandConversationService(db).beforePrivateDelivery(context, context.requesterChatId, transport, t);
    expect(sendText).toHaveBeenCalledOnce();
  });

  it('blocks PM if the preceding notice fails, then retries with the same delivery key', async () => {
    const service = new CommandConversationService(database());
    const sendText = vi.fn().mockRejectedValueOnce(new Error('group unavailable')).mockResolvedValue({ messageId: 'notice' });
    const transport = { sendText } as unknown as TransportAdapter;
    await expect(service.beforePrivateDelivery(context, context.requesterChatId, transport, t)).rejects.toThrow('group unavailable');
    await service.beforePrivateDelivery(context, context.requesterChatId, transport, t);
    expect(sendText.mock.calls[0]?.[2].idempotencyKey).toBe(sendText.mock.calls[1]?.[2].idempotencyKey);
  });

  it('never announces a private-origin conversation to its target group', async () => {
    const sendText = vi.fn();
    await new CommandConversationService(database()).beforePrivateDelivery({ ...context, originContext: 'private', originChatId: 'alice@lid' }, 'alice@lid', { sendText } as unknown as TransportAdapter, t);
    expect(sendText).not.toHaveBeenCalled();
  });

  it('never announces a conversation that no message invoked, such as a plugin\'s automatic start', async () => {
    const sendText = vi.fn();
    const { originMessageId: _invocation, ...automatic } = context;
    const service = new CommandConversationService(database());
    await service.beforePrivateDelivery({ ...automatic, originChatId: 'community@g.us' }, 'alice@lid', { sendText } as unknown as TransportAdapter, t);
    expect(sendText).not.toHaveBeenCalled();
  });

  it('gates plugin direct PM sends and removes private-to-group fallback', async () => {
    const sendText = vi.fn().mockResolvedValue({ messageId: 'sent' });
    const wrapped = commandConversationTransport({ sendText } as unknown as TransportAdapter,
      new CommandConversationService(database()), async () => t);
    await commandConversationExecution.run(context, () => wrapped.sendText('alice@lid', 'Private details', {
      privateDeliveryFallback: { chatId: 'origin@g.us', mentionedWids: ['alice@lid'] }
    }));
    expect(sendText.mock.calls.map(call => call[0])).toEqual(['origin@g.us', 'alice@lid']);
    expect(sendText.mock.calls[1]?.[2]?.privateDeliveryFallback).toBeUndefined();
  });

  it('retains the origin through delayed plugin jobs and announces a first PM after restart', async () => {
    const add = vi.fn().mockResolvedValue(undefined);
    await commandConversationExecution.run(context, () => enqueuePluginJob({ add } as never,
      { pluginId: 'test.plugin', jobName: 'later', payload: {}, delayMs: 1000 }));
    const data = JSON.parse(JSON.stringify(add.mock.calls[0]?.[1]));
    const service = new CommandConversationService(database());
    const sendText = vi.fn().mockResolvedValue({ messageId: 'sent' });
    const transport = commandConversationTransport({ sendText } as unknown as TransportAdapter, service, async () => t);
    const next = vi.fn().mockResolvedValue(undefined);
    await processBotJob({ data, timestamp: Date.now() } as never, {
      flowEngine: { commandConversations: service, workflowRuntimeBindingId: context.runtimeBindingId },
      pluginEvents: { dispatchPluginJob: async () => {
        await transport.sendText(context.requesterChatId, 'Delayed continuation');
        await enqueuePluginJob({ add: next } as never, { pluginId: 'test.plugin', jobName: 'child', payload: {} });
      } }
    } as never);
    expect(sendText.mock.calls.map(call => call[0])).toEqual([context.originChatId, context.requesterChatId]);
    expect(next.mock.calls[0]?.[1].payload.commandConversation.id).toBe(context.id);
  });

  it('rejects a delayed conversation delivered to another account runtime', async () => {
    const dispatchPluginJob = vi.fn();
    await expect(processBotJob({ data: { type: 'plugin.job', payload: {
      pluginId: 'test.plugin', jobName: 'later', payload: {}, commandConversation: context
    } }, timestamp: Date.now() } as never, {
      flowEngine: { workflowRuntimeBindingId: 'another-runtime' }, pluginEvents: { dispatchPluginJob }
    } as never)).rejects.toThrow('another runtime');
    expect(dispatchPluginJob).not.toHaveBeenCalled();
  });
});
