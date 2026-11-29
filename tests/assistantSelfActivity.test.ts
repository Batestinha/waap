import { OutboxDeliveryClass, OutboxStatus, type OutboxMessage } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  MemoryBotSendOriginStore,
  RedisBotSendOriginStore,
  botSendOriginForPlugin,
  botSendOriginMessageKey,
  createSendOriginRecordingTransport,
  currentBotSendOrigin,
  parseBotSendOrigin,
  withBotSendOrigin,
  type BotSendOriginStore
} from '../src/platform/delivery/sendOrigin';
import { OutboxService, outboxSendOrigin } from '../src/platform/outbox/outboxService';
import { MemoryAssistantAmbientContextStore, ASSISTANT_AMBIENT_OWN_MESSAGES_MAX } from '../src/platform/nlAssistant/ambientContext';
import { buildAssistantContext, labelMessageOrigin } from '../src/platform/nlAssistant/context';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { createCoreAssistantTools } from '../src/platform/nlAssistant/coreTools';
import { assistantDeveloperPrompt } from '../src/platform/nlAssistant/model';
import {
  ASSISTANT_ACTIVITY_RECENT_TOOL,
  createAssistantSelfActivityReader,
  type AssistantSelfActivityReader
} from '../src/platform/nlAssistant/selfActivity';
import type { AssistantToolContext, AssistantToolDescriptor } from '../src/platform/nlAssistant/tools';
import type { ChatArchiveSearchResult } from '../src/platform/chatArchive/chatArchiveService';
import type { NormalizedMessage, TransportAdapter } from '../src/platform/transport/transportTypes';

const GROUP = '120363000000000001@g.us';
const NOW = new Date('2026-11-29T12:00:00.000Z');

describe('bot send origins', () => {
  it('records the innermost origin of each send and nothing outside an origin', async () => {
    const store = new MemoryBotSendOriginStore();
    let counter = 0;
    const target = {
      sendText: vi.fn(async () => ({ messageId: `true_${GROUP}_3EB0AAAA${++counter}_bot@lid` })),
      getGroupCapabilities: async function (this: unknown) { return { self: this }; }
    };
    const transport = createSendOriginRecordingTransport(target as unknown as TransportAdapter, { store });
    await expect(transport.getGroupCapabilities(GROUP)).resolves.toEqual({ self: target });

    const weather = await withBotSendOrigin(botSendOriginForPlugin('official.weather'), () => transport.sendText(GROUP, 'Forecast'));
    const nested = await withBotSendOrigin(botSendOriginForPlugin('official.nl-assistant'), () =>
      withBotSendOrigin(botSendOriginForPlugin('official.community-events'), () => transport.sendText(GROUP, 'Reminder')));
    const bare = await transport.sendText(GROUP, 'Unattributed');
    await new Promise((resolve) => setImmediate(resolve));

    const origins = await store.lookup([weather.messageId!, nested.messageId!, bare.messageId!]);
    expect(origins.get(weather.messageId!)).toEqual({ kind: 'plugin', pluginId: 'official.weather' });
    expect(origins.get(nested.messageId!)).toEqual({ kind: 'plugin', pluginId: 'official.community-events' });
    expect(origins.has(bare.messageId!)).toBe(false);
    expect(currentBotSendOrigin()).toBeUndefined();
  });

  it('never records an authentication code, a failed send, or delays a send when the store fails', async () => {
    const store: BotSendOriginStore = {
      record: vi.fn(async () => { throw new Error('redis down'); }),
      lookup: vi.fn(async () => new Map())
    };
    const onError = vi.fn();
    const sendText = vi.fn()
      .mockResolvedValueOnce({ messageId: 'code-1' })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ messageId: 'ok-1' });
    const transport = createSendOriginRecordingTransport({ sendText } as unknown as TransportAdapter, { store, onError });
    const origin = botSendOriginForPlugin('official.onboarding');

    await withBotSendOrigin(origin, () => transport.sendText('person@lid', '123456', { sensitiveContent: 'authentication-code' }));
    await expect(withBotSendOrigin(origin, () => transport.sendText(GROUP, 'x'))).rejects.toThrow('offline');
    await expect(withBotSendOrigin(origin, () => transport.sendText(GROUP, 'y'))).resolves.toEqual({ messageId: 'ok-1' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(store.record).toHaveBeenCalledExactlyOnceWith({ messageId: 'ok-1', origin });
    expect(onError).toHaveBeenCalledOnce();
  });

  it('keys an origin by stanza ID, so any serialization of the same message finds it', async () => {
    const set = vi.fn(async () => 'OK');
    const mget = vi.fn(async (...keys: string[]) => keys.map((key) => key.endsWith(':3EB0STANZA')
      ? JSON.stringify({ kind: 'plugin', pluginId: 'official.weather' })
      : key.endsWith(':BROKEN') ? '{not json' : null));
    const store = new RedisBotSendOriginStore({ set, mget } as never, 'runtime-1', 60);

    await store.record({ messageId: `true_${GROUP}_3EB0STANZA_bot:3@lid`, origin: { kind: 'plugin', pluginId: 'official.weather' } });
    expect(set).toHaveBeenCalledWith('wabp:bot-send-origin:runtime-1:3EB0STANZA', '{"kind":"plugin","pluginId":"official.weather"}', 'EX', 60);
    const found = await store.lookup([`true_${GROUP}_3EB0STANZA`, 'BROKEN', 'missing']);
    expect(found.get(`true_${GROUP}_3EB0STANZA`)).toEqual({ kind: 'plugin', pluginId: 'official.weather' });
    expect([...found.keys()]).toHaveLength(1);
    expect(botSendOriginMessageKey('3EB0BARE')).toBe('3EB0BARE');
  });

  it('accepts only well-formed origins', () => {
    expect(parseBotSendOrigin({ kind: 'operator' })).toEqual({ kind: 'operator' });
    expect(parseBotSendOrigin({ kind: 'plugin' })).toBeUndefined();
    expect(parseBotSendOrigin({ kind: 'plugin', pluginId: 'bad id with spaces' })).toBeUndefined();
    expect(parseBotSendOrigin({ kind: 'root', pluginId: 'official.weather' })).toBeUndefined();
    expect(parseBotSendOrigin('plugin')).toBeUndefined();
  });
});

describe('outbox send origins', () => {
  it('stores the queuing origin with the row and restores it when the worker sends', async () => {
    const upsert = vi.fn(async ({ create }: { create: Partial<OutboxMessage> }) => ({ ...outboxRow(), ...create }));
    const service = new OutboxService({ outboxMessage: { upsert, updateMany: vi.fn() } } as never, { record: vi.fn() } as never, 'runtime-1');
    await withBotSendOrigin(botSendOriginForPlugin('official.community-events'), () => service.enqueue({
      dedupeKey: 'plugin:official.community-events:reminder-1', chatId: GROUP, payload: { kind: 'text', text: 'Tomorrow at 9' }
    }));
    expect(upsert.mock.calls[0]?.[0].create.payloadJson).toEqual({
      kind: 'text', text: 'Tomorrow at 9', origin: { kind: 'plugin', pluginId: 'official.community-events' }
    });

    const row = outboxRow({ chatId: GROUP, payloadJson: { kind: 'text', text: 'Tomorrow at 9', origin: { kind: 'plugin', pluginId: 'official.community-events' } } });
    const update = vi.fn(async () => row);
    const db = { outboxMessage: {
      findFirst: vi.fn(async ({ where }: { where: { deliveryClass?: OutboxDeliveryClass } }) => where.deliveryClass === row.deliveryClass ? row : null),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 1 })),
      update
    } };
    const seen: unknown[] = [];
    const transport = { sendText: vi.fn(async () => { seen.push(currentBotSendOrigin()); return { messageId: 'true_g_3EB0SENT' }; }) } as unknown as TransportAdapter;
    const worker = new OutboxService(db as never, { record: vi.fn() } as never, 'runtime-1', { sleep: async () => undefined });
    await expect(worker.sendNext(transport)).resolves.toMatchObject({ kind: 'sent' });
    expect(seen).toEqual([{ kind: 'plugin', pluginId: 'official.community-events' }]);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ providerMessageId: 'true_g_3EB0SENT' }) }));
  });

  it('attributes operator messages and guarded plugin deliveries without a stored origin', () => {
    expect(outboxSendOrigin({ kind: 'operator-message', content: { kind: 'text', text: 'hi' }, operatorPrincipalId: 'op', requestId: 'r' } as never))
      .toEqual({ kind: 'operator' });
    expect(outboxSendOrigin({ kind: 'text', text: 'ballot', deliveryGuard: { pluginId: 'official.poll-assistant', scopeId: 's', input: {} } }))
      .toEqual({ kind: 'plugin', pluginId: 'official.poll-assistant' });
    expect(outboxSendOrigin({ kind: 'poll', question: 'q', options: ['a', 'b'] })).toBeUndefined();
  });
});

describe('assistant ambient context with the bot’s own posts', () => {
  it('adds the latest own posts in their own small window without crowding out members', () => {
    const store = new MemoryAssistantAmbientContextStore();
    const message = groupMessage('current', 'Bot, já publicaste a previsão?');
    const members = [record('m1', '09:00', 'Alguém vem amanhã?', false), record('m2', '09:10', 'Eu vou', false)];
    const own = Array.from({ length: ASSISTANT_AMBIENT_OWN_MESSAGES_MAX + 3 }, (_, index) =>
      record(`own-${index}`, `08:${String(10 + index).padStart(2, '0')}`, `Post ${index} ${'x'.repeat(index === ASSISTANT_AMBIENT_OWN_MESSAGES_MAX + 2 ? 900 : 0)}`, true, index === 0
        ? undefined
        : { kind: 'plugin', pluginId: 'official.weather' }));

    const ambient = store.resolve({ scopeId: 'scope', message, maxMessages: 50, maxMessageCharacters: 800, now: NOW, supplementalRecords: members, ownRecords: own });

    expect(ambient?.window).toMatchObject({ returnedOwnMessages: ASSISTANT_AMBIENT_OWN_MESSAGES_MAX, maxOwnMessages: ASSISTANT_AMBIENT_OWN_MESSAGES_MAX });
    const ownMessages = ambient!.messages.filter((entry) => entry.fromMe);
    expect(ownMessages).toHaveLength(ASSISTANT_AMBIENT_OWN_MESSAGES_MAX);
    expect(ownMessages[0]).toMatchObject({ role: 'assistant', waMsgId: 'own-3', origin: { kind: 'plugin', pluginId: 'official.weather' } });
    expect(ownMessages.at(-1)?.text).toMatch(/^Post 8 x+\.\.\.$/);
    expect(ownMessages.at(-1)?.text.length).toBe(400);
    expect(ambient!.messages.filter((entry) => !entry.fromMe).map((entry) => entry.waMsgId)).toEqual(['m1', 'm2']);
    expect(ambient!.messages.map((entry) => entry.timestamp)).toEqual([...ambient!.messages.map((entry) => entry.timestamp)].sort());
  });

  it('keeps the existing member-only window when no own posts are supplied', () => {
    const store = new MemoryAssistantAmbientContextStore();
    const ambient = store.resolve({ scopeId: 'scope', message: groupMessage('current', 'hi'), maxMessages: 5, maxMessageCharacters: 200, now: NOW,
      supplementalRecords: [record('m1', '09:00', 'olá', false)] });
    expect(ambient?.window).not.toHaveProperty('returnedOwnMessages');
    expect(ambient?.messages.map((entry) => entry.role)).toEqual(['other']);
  });
});

describe('assistant self-activity reader', () => {
  it('finds a quoted feature post in this chat and names the feature that sent it', async () => {
    const origins = new MemoryBotSendOriginStore();
    await origins.record({ messageId: `true_${GROUP}_3EB0WEATHER`, origin: botSendOriginForPlugin('official.weather') });
    const findMessageByStanzaId = vi.fn(async () => archived({ waMsgId: `true_${GROUP}_3EB0WEATHER_bot@lid`, fromMe: true, bodyText: 'Chuva   amanhã às 9h' }));
    const reader = createAssistantSelfActivityReader({ archive: { listMessages: vi.fn(), findMessageByStanzaId }, origins });

    const quoted = await reader.quotedMessage({
      message: groupMessage('ask', '@bot porque disseste isto?', { messageId: `true_${GROUP}_3EB0WEATHER` }), quotesBot: true, now: NOW
    });

    expect(findMessageByStanzaId).toHaveBeenCalledWith({ chatId: GROUP, messageId: `true_${GROUP}_3EB0WEATHER`, includeCommunityRootGroups: true });
    expect(quoted).toMatchObject({ fromMe: true, text: 'Chuva amanhã às 9h', source: 'chat_archive', ageMinutes: 60,
      origin: { kind: 'plugin', pluginId: 'official.weather' } });
  });

  it('falls back to the quote snapshot, and returns nothing without either', async () => {
    const reader = createAssistantSelfActivityReader({
      archive: { listMessages: vi.fn(), findMessageByStanzaId: vi.fn(async () => null) },
      origins: new MemoryBotSendOriginStore()
    });
    const snapshot = await reader.quotedMessage({ message: groupMessage('ask', 'what?', {
      messageId: '3EB0SNAP', snapshot: { type: 'chat', body: 'Votação aberta', hasMedia: false }
    }), quotesBot: true });
    expect(snapshot).toMatchObject({ fromMe: true, text: 'Votação aberta', source: 'quoted_snapshot' });
    await expect(reader.quotedMessage({ message: groupMessage('ask', 'what?', { messageId: '3EB0NONE' }), quotesBot: false })).resolves.toBeUndefined();
    await expect(reader.quotedMessage({ message: groupMessage('ask', 'what?'), quotesBot: false })).resolves.toBeUndefined();
  });

  it('lists only this account’s own messages, oldest first, with their origins', async () => {
    const origins = new MemoryBotSendOriginStore();
    await origins.record({ messageId: 'true_g_3EB0NEW', origin: botSendOriginForPlugin('official.sticker-thief') });
    const listMessages = vi.fn(async () => [
      archived({ waMsgId: 'true_g_3EB0NEW', fromMe: true, timestamp: new Date('2026-11-29T11:00:00Z'), messageType: 'sticker', bodyText: '' }),
      archived({ waMsgId: 'false_g_3EB0MEMBER', fromMe: false, timestamp: new Date('2026-11-29T10:30:00Z') }),
      archived({ waMsgId: 'true_g_3EB0OLD', fromMe: true, timestamp: new Date('2026-11-29T10:00:00Z') })
    ]);
    const reader = createAssistantSelfActivityReader({ archive: { listMessages, findMessageByStanzaId: vi.fn() }, origins });
    const own = await reader.ownMessages({ chatId: GROUP, limit: 5 });
    expect(listMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: GROUP, fromMe: true, limit: 5, order: 'desc' }));
    expect(own.map((message) => message.waMsgId)).toEqual(['true_g_3EB0OLD', 'true_g_3EB0NEW']);
    expect(own[1]?.origin).toEqual({ kind: 'plugin', pluginId: 'official.sticker-thief' });
  });
});

describe('assistant context origin labels', () => {
  const manifests = [{ pluginId: 'official.weather', name: 'Weather' }];

  it('shows managed groups the feature name only, and administrators the plugin ID too', () => {
    expect(labelMessageOrigin({ kind: 'plugin', pluginId: 'official.weather' }, 'managed_group', manifests)).toEqual({ kind: 'plugin', feature: 'Weather' });
    expect(labelMessageOrigin({ kind: 'plugin', pluginId: 'official.weather' }, 'platform_admin', manifests))
      .toEqual({ kind: 'plugin', feature: 'Weather', pluginId: 'official.weather' });
    expect(labelMessageOrigin({ kind: 'plugin', feature: 'Weather' }, 'managed_group', [])).toEqual({ kind: 'plugin', feature: 'Weather' });
    expect(labelMessageOrigin({ kind: 'assistant', pluginId: 'official.nl-assistant' }, 'managed_group', manifests)).toEqual({ kind: 'assistant' });
    expect(labelMessageOrigin({ kind: 'operator' }, 'managed_group', manifests)).toBeUndefined();
    expect(labelMessageOrigin({ kind: 'operator' }, 'platform_admin', manifests)).toEqual({ kind: 'operator' });
  });

  it('passes the quoted message and own posts into the model context without plugin IDs in groups', async () => {
    const context = await buildAssistantContext({
      scopeId: 'scope-1', actorWid: 'person@lid', assistantConfig: parseAssistantConfig({}), permission: { allowed: true, reasons: [] },
      plane: 'managed_group', groupWid: GROUP,
      quotedMessage: { waMsgId: 'q', fromMe: true, type: 'chat', text: 'Chuva', hasMedia: false, source: 'chat_archive',
        origin: { kind: 'plugin', pluginId: 'official.weather' } },
      ambientConversation: { source: 'count_bounded_group_messages', relevancePolicy: 'candidate_only',
        window: { maxMessages: 5, returnedMessages: 1, referenceTimestamp: NOW.toISOString() },
        messages: [{ role: 'assistant', waMsgId: 'own', chatId: GROUP, fromMe: true, timestamp: NOW.toISOString(), type: 'chat',
          text: 'Post', source: 'ambient_context_store', origin: { kind: 'plugin', pluginId: 'official.weather' } }] }
    });
    expect(context.quotedMessage).toMatchObject({ text: 'Chuva', origin: { kind: 'plugin' } });
    expect(JSON.stringify(context)).not.toContain('official.weather');
  });
});

describe('assistant.activity.recent', () => {
  it('lists this chat’s own posts and undelivered messages in plain language for groups', async () => {
    const reader: AssistantSelfActivityReader = {
      quotedMessage: vi.fn(),
      ownMessages: vi.fn(async () => [
        { waMsgId: 'a', chatId: GROUP, timestamp: new Date(Date.now() - 30 * 60_000), type: 'chat', text: 'Previsão: sol', hasMedia: false,
          origin: { kind: 'plugin' as const, pluginId: 'official.weather' } },
        { waMsgId: 'b', chatId: GROUP, timestamp: new Date(Date.now() - 10 * 60_000), type: 'sticker', text: '', hasMedia: true }
      ]),
      undeliveredMessages: vi.fn(async () => [{ chatId: GROUP, queuedAt: new Date(Date.now() - 5 * 60_000), status: 'failed' as const, attempts: 5,
        kind: 'text' as const, text: 'Lembrete: treino', origin: { kind: 'plugin' as const, pluginId: 'official.community-events' }, lastError: 'provider timeout' }])
    };
    const tool = createCoreAssistantTools({ selfActivity: reader }).find((candidate) => candidate.descriptor.name === ASSISTANT_ACTIVITY_RECENT_TOOL)!;
    expect(tool.descriptor).toMatchObject({ mutation: 'none', approval: 'never' });

    const group = await tool.run(toolContext('managed_group'), { hours: 24 });
    const lines = (group.content as { lines: string[] }).lines;
    expect(reader.ownMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: GROUP, limit: 12 }));
    expect(lines.join('\n')).toContain('my Weather feature · Previsão: sol');
    expect(lines.join('\n')).toContain('me · [sticker] (no text)');
    expect(lines.join('\n')).toContain('one of my features · sending failed · text: Lembrete: treino');
    expect(lines.join('\n')).not.toMatch(/official\.|provider timeout/);

    const admin = await tool.run(toolContext('platform_admin'), {});
    expect((admin.content as { lines: string[] }).lines.join('\n')).toContain('(official.community-events) · sending failed');
    expect((admin.content as { lines: string[] }).lines.join('\n')).toContain('error: provider timeout');
  });

  it('is only offered when the self-activity reader is available', () => {
    expect(createCoreAssistantTools().some((tool) => tool.descriptor.name === ASSISTANT_ACTIVITY_RECENT_TOOL)).toBe(false);
  });
});

describe('assistant identity prompt', () => {
  it('speaks as the bot account and adds the self-activity lines only when they apply', () => {
    const base = assistantDeveloperPrompt({ question: 'q', context: {} as never, tools: [], history: [] });
    expect(base).toContain('You are this WhatsApp bot account in conversation.');
    expect(base).toContain('a missing memory is not evidence that something did not happen');
    expect(base).not.toContain('hosting platform.');
    expect(base).not.toContain('assistant.activity.recent');
    expect(base).not.toContain('context.quotedMessage is');

    const withActivity = assistantDeveloperPrompt({
      question: 'q',
      context: { quotedMessage: { fromMe: true }, ambientConversation: { messages: [{ fromMe: true }] } } as never,
      tools: [descriptor(ASSISTANT_ACTIVITY_RECENT_TOOL)],
      history: []
    });
    expect(withActivity).toContain('check context.quotedMessage, your own ambient messages and assistant.activity.recent');
    expect(withActivity).toContain('say you cannot confirm it rather than deny it');
    expect(withActivity).toContain('context.quotedMessage is the message the requester replied to');
    expect(withActivity).toContain('Ambient messages with fromMe=true are your own recent posts');
  });
});

function record(id: string, time: string, text: string, fromMe: boolean, origin?: { kind: 'plugin'; pluginId: string }) {
  return {
    chatId: GROUP, waMsgId: id, authorWid: fromMe ? '' : 'member@lid', senderWid: fromMe ? '' : 'member@lid', fromMe,
    timestamp: `2026-11-29T${time}:00.000Z`, type: 'chat', text, ...(origin ? { origin } : {})
  };
}

function groupMessage(id: string, body: string, replyTo?: NormalizedMessage['replyTo']): NormalizedMessage {
  return {
    id, chatId: GROUP, authorWid: 'member@lid', senderWid: 'member@lid', fromMe: false, timestamp: NOW, body, type: 'chat',
    context: 'group', hasMedia: false, links: [], mentions: [], ...(replyTo ? { replyTo } : {})
  } as unknown as NormalizedMessage;
}

function archived(input: Partial<ChatArchiveSearchResult>): ChatArchiveSearchResult {
  return {
    searchDocumentId: `doc-${input.waMsgId ?? 'x'}`, waMessageId: `row-${input.waMsgId ?? 'x'}`, waMsgId: 'x', chatId: GROUP, fromMe: false,
    timestamp: new Date('2026-11-29T11:00:00.000Z'), messageType: 'chat', bodyText: 'text', mentions: [], reactions: [], hasMedia: false,
    ...input
  } as ChatArchiveSearchResult;
}

function toolContext(plane: 'managed_group' | 'platform_admin'): AssistantToolContext {
  return {
    message: { chatId: GROUP },
    context: { plane, plugins: [{ pluginId: 'official.weather', name: 'Weather', description: 'Weather' }] }
  } as unknown as AssistantToolContext;
}

function descriptor(name: string): AssistantToolDescriptor {
  return { name, description: name, inputSchema: {}, outputSchema: {}, mutation: 'none', dangerous: false, approval: 'never' };
}

function outboxRow(input: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    operatorPrincipalId: null, providerMessageId: null, id: 'outbox-1', runtimeBindingId: 'runtime-1', dedupeKey: 'dedupe-1',
    chatId: 'chat@c.us', payloadJson: { kind: 'text', text: 'hello' }, deliveryClass: OutboxDeliveryClass.BACKGROUND,
    status: OutboxStatus.PENDING, attempts: 0, nextAttemptAt: null, lastError: null,
    createdAt: new Date('2026-09-01T09:59:00.000Z'), sentAt: null, ...input
  };
}
