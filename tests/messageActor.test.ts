import { describe, expect, it } from 'vitest';
import { messageWithActor, resolveMessageActor } from '../src/platform/identity/messageActor';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

describe('message actor resolution', () => {
  it('uses the authoritative stable principal for a from-me private message', async () => {
    const transport = new MockTransportAdapter('owner@c.us');
    const identityAddresses = new IdentityAddressTestDouble([
      { wid: 'owner-device@lid', aliases: ['owner-device@lid', 'owner@c.us'] }
    ]);
    const message = normalizedMessage({
      chatId: 'owner-device@lid',
      senderWid: 'owner-device@lid',
      fromMe: true,
      body: '/help'
    });

    const actor = await resolveMessageActor(message, identityAddresses, transport);

    expect(actor).toMatchObject({
      wid: 'owner@c.us',
      identityAddress: { identityId: 'identity:owner@c.us' },
      fromMe: true
    });
    expect(messageWithActor(message, actor)).toMatchObject({
      senderWid: 'owner@c.us',
      authorWid: 'owner@c.us'
    });
  });

  it('includes the current bot wid when it differs from the self-addressed chat id', async () => {
    const transport = new MockTransportAdapter('owner@c.us');
    const identityAddresses = new IdentityAddressTestDouble([
      { wid: 'owner-device@lid', aliases: ['owner-device@lid', 'owner@c.us'] }
    ]);
    const message = normalizedMessage({
      chatId: 'owner@c.us',
      senderWid: 'owner-device@lid',
      fromMe: true,
      body: '/help'
    });

    const actor = await resolveMessageActor(message, identityAddresses, transport);

    expect(actor).toMatchObject({
      wid: 'owner@c.us',
      identityAddress: { identityId: 'identity:owner@c.us' },
      fromMe: true
    });
  });

  it('leaves normal inbound senders unchanged', async () => {
    const transport = new MockTransportAdapter('bot@c.us');
    const identityAddresses = new IdentityAddressTestDouble();
    const message = normalizedMessage({
      chatId: 'user@c.us',
      senderWid: 'user@c.us',
      fromMe: false,
      body: '/help'
    });

    const actor = await resolveMessageActor(message, identityAddresses, transport);

    expect(actor).toMatchObject({
      wid: 'user@c.us',
      identityAddress: { identityId: 'identity:user@c.us' },
      fromMe: false
    });
  });

  it('uses the identity service result instead of projecting transport aliases downstream', async () => {
    const transport = new MockTransportAdapter('bot@c.us', [], [], {
      'user-device@lid': ['351912345678@c.us']
    });
    const identityAddresses = new IdentityAddressTestDouble([
      { wid: 'user-device@lid', aliases: ['user-device@lid', '351912345678@c.us'] }
    ]);
    const message = normalizedMessage({
      chatId: 'user-device@lid',
      senderWid: 'user-device@lid',
      fromMe: false,
      body: '/help'
    });

    const actor = await resolveMessageActor(message, identityAddresses, transport);

    expect(actor).toMatchObject({
      wid: '351912345678@c.us',
      identityAddress: { identityId: 'identity:351912345678@c.us' },
      fromMe: false
    });
  });
});

function normalizedMessage(input: {
  chatId: string;
  senderWid: string;
  fromMe: boolean;
  body: string;
}): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: input.chatId,
    authorWid: input.senderWid,
    senderWid: input.senderWid,
    fromMe: input.fromMe,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: input.body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}
