import { FlowSessionStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { FlowEngine } from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition } from '../src/adminBot/flows/flowTypes';
import type { NormalizedMessage, OutboundSendResult, SendTextOptions } from '../src/platform/transport/transportTypes';
import { MockTransportAdapter } from './support/transportTypes';

const privateDefinition: FlowDefinition = {
  flowType: 'test.private-continuation',
  t: (key) => key,
  initialStepId: 'album',
  context: 'private',
  timeoutMinutes: 10,
  completionReply: false,
  steps: {
    album: {
      id: 'album',
      kind: 'text',
      prompt: 'Which album?'
    }
  }
};

describe('FlowEngine private continuations', () => {
  it('continues a group-originated flow in the recipient private conversation', async () => {
    const fixture = createFixture();

    const started = await fixture.engine.startPrivateContinuation({
      definition: privateDefinition,
      originMessage: groupMessage('/send gallery'),
      recipientWid: 'diogo@c.us',
      scopeId: 'scope-topo-mar',
      initialData: { targetGroupWid: 'cordas@g.us' }
    });

    expect(started).toEqual({ flowSessionId: 'flow-session-1' });
    expect(fixture.createdSession()).toMatchObject({
      runtimeBindingId: 'runtime-1',
      flowType: privateDefinition.flowType,
      chatId: 'diogo@c.us',
      originChatId: 'cordas@g.us',
      originContext: 'GROUP',
      conversationChatId: 'diogo@c.us',
      conversationContext: 'PRIVATE',
      identityId: 'diogo@c.us',
      scopeId: 'scope-topo-mar',
      stateJson: {
        currentStepId: 'album',
        history: [],
        data: { targetGroupWid: 'cordas@g.us' }
      }
    });
    expect(fixture.transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'diogo@c.us',
      kind: 'text',
      payload: expect.objectContaining({ text: expect.stringContaining('Which album?') })
    }));

    await fixture.engine.handleFlowInput(privateMessage('Summer 2026'), 'Summer 2026');

    expect(fixture.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        runtimeBindingId: 'runtime-1',
        conversationContext: 'PRIVATE',
        OR: expect.arrayContaining([
          { chatId: { in: ['diogo@c.us'] } },
          { identityId: { in: ['diogo@c.us'] } }
        ])
      })
    }));
    await expect(fixture.engine.getSessionSnapshot(started.flowSessionId)).resolves.toMatchObject({
      status: FlowSessionStatus.COMPLETED,
      chatId: 'diogo@c.us',
      originChatId: 'cordas@g.us',
      conversationChatId: 'diogo@c.us',
      identityId: 'diogo@c.us',
      state: {
        currentStepId: 'album',
        history: ['album'],
        data: {
          targetGroupWid: 'cordas@g.us',
          album: 'Summer 2026'
        }
      }
    });
  });

  it('keeps startFlow context validation backward compatible', async () => {
    const fixture = createFixture();

    await expect(fixture.engine.startFlow({
      definition: privateDefinition,
      message: groupMessage('/send gallery'),
      conversationChatId: 'diogo@c.us',
      conversationContext: 'private'
    })).rejects.toThrow('This flow must be started in a private chat.');

    expect(fixture.transport.sentMessages).toEqual([]);
    expect(fixture.createdSession()).toBeUndefined();
  });

  it('retains group origin metadata when private delivery falls back to that group', async () => {
    const transport = new PrivateRefusalTransport();
    const fixture = createFixture(transport);

    const started = await fixture.engine.startPrivateContinuation({
      definition: privateDefinition,
      originMessage: groupMessage('/send gallery'),
      recipientWid: 'diogo@c.us',
      privateDeliveryFallback: {
        chatId: 'cordas@g.us',
        mentionedWids: ['diogo@c.us'],
        quotedMessageId: 'origin-message-1'
      }
    });

    expect(started).toEqual({
      flowSessionId: 'flow-session-1',
      privateDeliveryFallback: {
        chatId: 'cordas@g.us',
        mentionedWids: ['diogo@c.us'],
        quotedMessageId: 'origin-message-1',
        reason: 'private delivery refused'
      }
    });
    expect(fixture.initialCreateData()).toMatchObject({
      chatId: 'diogo@c.us',
      originChatId: 'cordas@g.us',
      originContext: 'GROUP',
      conversationChatId: 'diogo@c.us',
      conversationContext: 'PRIVATE',
      identityId: 'diogo@c.us'
    });
    await expect(fixture.engine.getSessionSnapshot(started.flowSessionId)).resolves.toMatchObject({
      status: FlowSessionStatus.ACTIVE,
      chatId: 'cordas@g.us',
      originChatId: 'cordas@g.us',
      conversationChatId: 'cordas@g.us',
      identityId: 'diogo@c.us'
    });
    expect(fixture.update).toHaveBeenCalledWith({
      where: { id: 'flow-session-1' },
      data: {
        chatId: 'cordas@g.us',
        conversationChatId: 'cordas@g.us',
        conversationContext: 'GROUP'
      }
    });
  });

  it('rejects a group WID as a private continuation recipient', async () => {
    const fixture = createFixture();

    await expect(fixture.engine.startPrivateContinuation({
      definition: privateDefinition,
      originMessage: groupMessage('/send gallery'),
      recipientWid: 'another-group@g.us'
    })).rejects.toThrow('A private flow continuation requires a private recipient WID.');

    expect(fixture.createdSession()).toBeUndefined();
  });
});

class PrivateRefusalTransport extends MockTransportAdapter {
  override async sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    const sent = await super.sendText(chatId, text, options);
    if (chatId === 'diogo@c.us' && options?.privateDeliveryFallback) {
      return {
        ...sent,
        deliveryChatId: options.privateDeliveryFallback.chatId,
        privateDeliveryFallback: {
          ...options.privateDeliveryFallback,
          reason: 'private delivery refused'
        }
      };
    }
    return sent;
  }
}

function createFixture(transport: MockTransportAdapter = new MockTransportAdapter()) {
  let session: Record<string, any> | undefined;
  let createData: Record<string, any> | undefined;
  const findMany = vi.fn(async () => session?.status === FlowSessionStatus.ACTIVE ? [session] : []);
  const update = vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
    if (!session || session.id !== where.id) {
      throw new Error(`Unknown flow session ${where.id}`);
    }
    Object.assign(session, data, { updatedAt: new Date() });
    return session;
  });
  const db = {
    flowSession: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createData = structuredClone(data);
        session = {
          id: 'flow-session-1',
          status: FlowSessionStatus.ACTIVE,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data
        };
        return session;
      }),
      update,
      findMany,
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
        session?.id === where.id ? session : null
      ))
    },
    menuOption: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 0 }))
    }
  };
  return {
    engine: new FlowEngine(transport, db as never, undefined, undefined, 'runtime-1'),
    transport,
    findMany,
    update,
    initialCreateData: () => createData,
    createdSession: () => session
  };
}

function groupMessage(body: string): NormalizedMessage {
  return {
    id: 'origin-message-1',
    chatId: 'cordas@g.us',
    authorWid: 'diogo@lid',
    senderWid: 'diogo@lid',
    senderDisplayName: 'Diogo Batista',
    fromMe: false,
    timestamp: new Date('2026-08-02T22:31:37.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group'
  };
}

function privateMessage(body: string): NormalizedMessage {
  return {
    ...groupMessage(body),
    id: 'private-message-1',
    chatId: 'diogo@c.us',
    authorWid: 'diogo@c.us',
    senderWid: 'diogo@c.us',
    context: 'private'
  };
}
