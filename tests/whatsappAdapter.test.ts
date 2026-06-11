import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AppConfig } from '../src/config';
import { logger } from '../src/logger';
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

  it('normalizes outgoing self messages as sent by the current bot account', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    await fake.client.emit('message_create', rawMessage({
      id: 'self-message-1',
      from: 'owner-device@lid',
      to: 'owner@c.us',
      fromMe: true,
      body: '/help'
    }));

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      id: 'self-message-1',
      chatId: 'owner@c.us',
      senderWid: 'owner@c.us',
      fromMe: true,
      body: '/help',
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

  it('logs message event handler failures without rejecting the event', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const error = new Error('handler failed');
    const loggerError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    try {
      await adapter.start({ onMessage: vi.fn().mockRejectedValue(error) });

      await expect(fake.client.emit('message', rawMessage({
        id: 'incoming-message-2',
        from: 'user@c.us',
        to: 'owner@c.us',
        fromMe: false,
        body: '/help'
      }))).resolves.toBeUndefined();

      expect(loggerError).toHaveBeenCalledWith(
        { error, event: 'message' },
        'WhatsApp event handler failed'
      );
    } finally {
      loggerError.mockRestore();
    }
  });

  it('treats failed contact lookups as not known contacts', async () => {
    fake.client = new FakeWhatsappClient();
    fake.client.getContactByIdResult = new Error('lookup failed');
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const loggerDebug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);

    try {
      await adapter.start({});

      await expect(adapter.isKnownContact('user@lid')).resolves.toBe(false);
      expect(loggerDebug).toHaveBeenCalledWith(
        { error: fake.client.getContactByIdResult, wid: 'user@lid' },
        'Unable to resolve WhatsApp contact'
      );
    } finally {
      loggerDebug.mockRestore();
    }
  });

  it('validates poll content from runtime poll limits when they are exposed', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    (globalThis as Record<string, unknown>).Store = {
      PollComposer: {
        pollNameMaxCharacters: 5,
        pollOptionMaxCharacters: 8
      }
    };

    try {
      await adapter.start({});

      await expect(adapter.validatePollContent('short', ['1) ok'])).resolves.toMatchObject({
        titleFits: true,
        optionsFit: true,
        limits: {
          titleMaxCharacters: 5,
          optionMaxCharacters: 8
        }
      });
      await expect(adapter.validatePollContent('too long', ['1) definitely too long'])).resolves.toMatchObject({
        titleFits: false,
        optionsFit: false
      });
    } finally {
      delete (globalThis as Record<string, unknown>).Store;
    }
  });

  it('sends documents from file paths', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);
    const dir = await mkdtemp(join(tmpdir(), 'wa-adapter-'));
    const path = join(dir, 'doc.txt');
    await writeFile(path, 'hello');

    await adapter.start({});
    await expect(adapter.sendDocument('user@c.us', {
      filename: 'doc.txt',
      mimeType: 'text/plain',
      path
    })).resolves.toEqual({ messageId: 'sent-message-1' });

    expect(fake.client.sentMessages).toHaveLength(1);
  });

  it('evicts old raw messages from the media lookup cache', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig, { messageCacheLimit: 2 });

    await adapter.start({});
    await fake.client.emit('message', rawMediaMessage('message-1'));
    await fake.client.emit('message', rawMediaMessage('message-2'));
    await fake.client.emit('message', rawMediaMessage('message-3'));

    await expect(adapter.downloadMedia('message-1')).resolves.toBeNull();
    await expect(adapter.downloadMedia('message-2')).resolves.toMatchObject({
      filename: 'message-2.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('message-2')
    });
  });

  it('falls back to a text message for scheduled events when native support is unavailable', async () => {
    fake.client = new FakeWhatsappClient();
    const adapter = new WhatsappWebJsAdapter({} as AppConfig);

    await adapter.start({});
    await adapter.sendScheduledEvent('group@g.us', {
      title: 'Planning',
      startsAt: new Date('2026-06-10T12:00:00.000Z'),
      timezone: 'Europe/Lisbon'
    });

    expect(fake.client.sentMessages[0]).toEqual(expect.objectContaining({
      chatId: 'group@g.us',
      content: expect.stringContaining('Event: Planning')
    }));
  });
});

class FakeWhatsappClient {
  readonly listeners = new Map<string, (...args: any[]) => unknown>();
  readonly sentMessages: Array<{ chatId: string; content: unknown; options?: Record<string, unknown> }> = [];
  readonly info = { wid: { _serialized: 'owner@c.us' } };
  getContactByIdResult: unknown = { isMyContact: true };
  readonly pupPage = {
    evaluate: async <T>(pageFunction: () => T | Promise<T>): Promise<T> => pageFunction()
  };

  on(event: string, listener: (...args: any[]) => unknown): void {
    this.listeners.set(event, listener);
  }

  async emit(event: string, ...args: any[]): Promise<void> {
    await this.listeners.get(event)?.(...args);
  }

  async initialize(): Promise<void> {}

  async destroy(): Promise<void> {}

  async sendMessage(chatId: string, content: unknown, options?: Record<string, unknown>): Promise<unknown> {
    this.sentMessages.push({
      chatId,
      content,
      ...(options ? { options } : {})
    });
    return { id: { _serialized: 'sent-message-1' } };
  }

  async getChats(): Promise<unknown[]> {
    return [];
  }

  async getChatById(): Promise<unknown> {
    return { participants: [] };
  }

  async getContactById(): Promise<unknown> {
    if (this.getContactByIdResult instanceof Error) {
      throw this.getContactByIdResult;
    }
    return this.getContactByIdResult;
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

function rawMediaMessage(id: string) {
  return {
    ...rawMessage({
      id,
      from: 'user@c.us',
      to: 'owner@c.us',
      fromMe: false,
      body: ''
    }),
    hasMedia: true,
    downloadMedia: async () => ({
      filename: `${id}.txt`,
      mimetype: 'text/plain',
      data: Buffer.from(id).toString('base64')
    })
  };
}
