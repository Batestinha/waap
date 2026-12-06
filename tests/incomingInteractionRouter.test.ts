import { describe, expect, it, vi } from 'vitest';
import { routeIncomingInteraction } from '../src/adminBot/router/incomingInteractionRouter';
import { routeReplyOrCommand } from '../src/adminBot/router/replyRouter';
import { WorkspaceConnectorInvocationResultV2Schema, WorkspaceConnectorSessionInputV2Schema } from '../packages/workspace-connector-contracts/src';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('incoming attachments while a finish prompt is open', () => {
  for (const type of ['document', 'image', 'video', 'audio']) {
    for (const quoted of [false, true]) it(`delivers ${quoted ? 'quoted' : 'unquoted'} ${type} to media consumers without treating its caption as a choice`, async () => {
      const transport = new MockTransportAdapter();
      const message: NormalizedMessage = { id: 'file-1', chatId: 'author@lid', senderWid: 'author@lid',
        authorWid: 'author@lid', fromMe: false, timestamp: new Date(), type, body: '1', hasMedia: true,
        links: [], mentions: [], context: 'private', ...(quoted ? { replyTo: { messageId: 'finish-prompt' } } : {}) };
      const flowLookup = { observePlainReply: vi.fn().mockResolvedValue({ handled: true, locked: false }),
        observeQuotedReply: vi.fn().mockResolvedValue({ handled: true, locked: false }),
        hasActiveFlow: vi.fn().mockResolvedValue(true), handleFlowInput: vi.fn(), dispatchPromptLock: vi.fn() };
      const dispatchMedia = vi.fn();
      const actor = testMessageActor(message.senderWid);
      const commandRouter = { resolveActor: async () => actor, route: vi.fn() };
      await routeIncomingInteraction({ message, flowLookup, transport, dispatchPromptLock: flowLookup.dispatchPromptLock,
        onUnclaimed: async () => {
          await dispatchMedia(message);
          await routeReplyOrCommand({ message, actor, commandRouter: commandRouter as never, flowLookup, transport });
        } });
      expect(dispatchMedia).toHaveBeenCalledExactlyOnceWith(message);
      expect(flowLookup.observePlainReply).not.toHaveBeenCalled();
      expect(flowLookup.observeQuotedReply).not.toHaveBeenCalled();
      expect(flowLookup.handleFlowInput).not.toHaveBeenCalled();
      expect(commandRouter.route).not.toHaveBeenCalled();
    });
  }

  it('retains prompt ownership for a text finish answer', async () => {
    const lock = { flowPromptId: 'finish' };
    const dispatchPromptLock = vi.fn(), onUnclaimed = vi.fn();
    await routeIncomingInteraction({ message: { type: 'chat', hasMedia: false, context: 'private', body: '1',
      senderWid: 'author@lid', chatId: 'author@lid', fromMe: false } as NormalizedMessage,
      flowLookup: { observePlainReply: vi.fn().mockResolvedValue({ handled: true, locked: true, lock }), observeQuotedReply: vi.fn() },
      transport: new MockTransportAdapter(), dispatchPromptLock, onUnclaimed });
    expect(dispatchPromptLock).toHaveBeenCalledExactlyOnceWith(lock);
    expect(onUnclaimed).not.toHaveBeenCalled();
  });
});

it('never matches the bot account\'s own message (a native control WhatsApp echoed back) against open prompts', async () => {
  const flowLookup = { observeNativeReply: vi.fn(), observePlainReply: vi.fn(), observeQuotedReply: vi.fn() };
  const onUnclaimed = vi.fn(), dispatchPromptLock = vi.fn();
  // In a private chat the bot's own message is attributed to the other person.
  const echo = { id: 'true_author@lid_FORM', type: 'form-offer', context: 'private', hasMedia: false, body: 'Two quick questions first:',
    senderWid: 'author@lid', chatId: 'author@lid', fromMe: true } as NormalizedMessage;
  await routeIncomingInteraction({ message: echo, flowLookup, transport: new MockTransportAdapter(), dispatchPromptLock, onUnclaimed,
    botOwnMessage: true });
  await routeIncomingInteraction({ message: { ...echo, replyTo: { messageId: 'prompt' } }, flowLookup,
    transport: new MockTransportAdapter(), dispatchPromptLock, onUnclaimed, botOwnMessage: true });
  expect(flowLookup.observePlainReply).not.toHaveBeenCalled();
  expect(flowLookup.observeQuotedReply).not.toHaveBeenCalled();
  expect(flowLookup.observeNativeReply).not.toHaveBeenCalled();
  expect(dispatchPromptLock).not.toHaveBeenCalled();
  expect(onUnclaimed.mock.calls).toEqual([['ordinary'], ['ordinary']]);
});

it('keeps an unmatched native control with a slash label out of ordinary command handling', async () => {
  const ordinary = vi.fn(), structured = vi.fn();
  const flowLookup = {observeNativeReply:vi.fn().mockResolvedValue({handled:false}),observePlainReply:vi.fn(),observeQuotedReply:vi.fn()};
  const message={type:'chat',context:'private',hasMedia:false,body:'/cancel',payload:{version:1,kind:'interactive_response',response:{controlType:'template',selectedId:'unrelated'}}} as NormalizedMessage;
  await routeIncomingInteraction({message,flowLookup,transport:new MockTransportAdapter(),dispatchPromptLock:vi.fn(),
    onUnclaimed: async kind => {if(kind==='structured') structured();else ordinary();}});
  expect(structured).toHaveBeenCalledOnce();
  expect(ordinary).not.toHaveBeenCalled();
  expect(flowLookup.observePlainReply).not.toHaveBeenCalled();
});

it('validates explicit multiple choices without changing single-choice messages', () => {
  expect(WorkspaceConnectorSessionInputV2Schema.parse({ kind: 'choices', choiceIds: ['person:1', 'person:2'] }).kind).toBe('choices');
  expect(WorkspaceConnectorSessionInputV2Schema.safeParse({ kind: 'choices', choiceIds: ['person:1', 'person:1'] }).success).toBe(false);
  expect(WorkspaceConnectorSessionInputV2Schema.safeParse({ kind: 'choices', choiceIds: [] }).success).toBe(false);
  expect(WorkspaceConnectorSessionInputV2Schema.parse({ kind: 'choice', choiceId: 'confirm' })).toEqual({ kind: 'choice', choiceId: 'confirm' });
  expect(WorkspaceConnectorInvocationResultV2Schema.parse({ protocolVersion: 2, invocationId: 'members', actions: [{
    kind: 'choice', route: { kind: 'origin' }, prompt: 'Members', selectionRule: 'MULTIPLE', choices: [{ id: 'person:1', label: 'One' }]
  }] }).actions[0]?.kind).toBe('choice');
});
