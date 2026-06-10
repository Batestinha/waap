import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config';
import { WhatsappWebJsAdapter } from '../src/wa/whatsappAdapter';

const fake = vi.hoisted(() => ({
  client: undefined as FakeWhatsappClient | undefined
}));

vi.mock('../src/wa/clientFactory', () => ({
  createWhatsappClient: () => fake.client
}));

describe('WhatsappWebJsAdapter', () => {
  it('forwards outgoing self messages from message_create', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    await fake.client.emit('message_create', rawMessage({
      id: 'self-message-1',
      from: 'owner@c.us',
      to: 'owner@c.us',
      fromMe: true,
      body: '1'
    }));

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      id: 'self-message-1',
      chatId: 'owner@c.us',
      senderWid: 'owner@c.us',
      fromMe: true,
      body: '1',
      context: 'private'
    }));
  });

  it('does not forward non-self message_create events', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    await fake.client.emit('message_create', rawMessage({
      id: 'incoming-created-1',
      from: 'user@c.us',
      to: 'owner@c.us',
      fromMe: false,
      body: 'hello'
    }));

    expect(onMessage).not.toHaveBeenCalled();
  });

  it('keeps forwarding normal inbound message events', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    await fake.client.emit('message', rawMessage({
      id: 'incoming-message-1',
      from: 'user@c.us',
      to: 'owner@c.us',
      fromMe: false,
      body: '/help'
    }));

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      id: 'incoming-message-1',
      chatId: 'user@c.us',
      senderWid: 'user@c.us',
      fromMe: false,
      body: '/help'
    }));
  });
});

class FakeWhatsappClient {
  readonly listeners = new Map<string, (...args: any[]) => unknown>();
  readonly info = { wid: { _serialized: 'owner@c.us' } };

  on(event: string, listener: (...args: any[]) => unknown): void {
    this.listeners.set(event, listener);
  }

  async emit(event: string, ...args: any[]): Promise<void> {
    await this.listeners.get(event)?.(...args);
  }

  async initialize(): Promise<void> {}

  async destroy(): Promise<void> {}

  async sendMessage(): Promise<unknown> {
    return { id: { _serialized: 'sent-message-1' } };
  }

  async getChats(): Promise<unknown[]> {
    return [];
  }

  async getChatById(): Promise<unknown> {
    return { participants: [] };
  }
}

function rawMessage(input: {
  id: string;
  from: string;
  to: string;
  fromMe: boolean;
  body: string;
}) {
  return {
    id: { _serialized: input.id },
    from: input.from,
    to: input.to,
    fromMe: input.fromMe,
    timestamp: 1781059700,
    type: 'chat',
    body: input.body,
    hasMedia: false,
    mentionedIds: []
  };
}
