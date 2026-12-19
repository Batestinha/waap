import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/platform/config/runtimeConfig';
import { ChatArchiveExportService } from '../src/platform/chatArchive/chatArchiveExportService';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { pendingMessageRetentionMs } from '../src/platform/operatorConsole/operatorPendingMessage';
describe('shared operator archive browser', () => {
  it('refreshes thumbnails across the same crew as the initial conversation list', async () => {
    const db = {
      botSetting: { findUnique: vi.fn(async () => ({
        valueJson: { crews: [{ id: 'crew', employerBindingId: 'employer', workers: [{ bindingId: 'worker' }] }] }
      })) },
      scopeAccountTransfer: { findMany: vi.fn(async () => []) }
    };
    const operations = new OperatorConsoleOperationsService(db as never, loadConfig({
      DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture',
      REDIS_URL: 'redis://127.0.0.1:1', SECRET_ENCRYPTION_KEY: '0'.repeat(64),
      WHATSAPP_ACCOUNT_ID: 'fixture-account', RUNTIME_BINDING_ID: 'employer'
    }));
    const internals = operations as unknown as {
      runtimeContextFromBody(input: unknown): Promise<unknown>;
      chatArchiveForRuntime(context: unknown): unknown;
      crewInboxAvatars(input: { crewId: string; chatIds: string[] }): Promise<unknown>;
    };
    vi.spyOn(internals, 'runtimeContextFromBody').mockResolvedValue({ runtimeBindingId: 'employer' });
    const conversationAvatarDataUrls = vi.fn(async () => new Map([['group@g.us', 'newest-photo']]));
    const forReadBindings = vi.fn(() => ({ conversationAvatarDataUrls }));
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue({ forReadBindings });

    await expect(internals.crewInboxAvatars({ crewId: 'crew', chatIds: ['group@g.us'] }))
      .resolves.toEqual([{ id: 'group@g.us', avatarDataUrl: 'newest-photo' }]);
    expect(forReadBindings).toHaveBeenCalledWith(['employer', 'worker']);
  });

  it('lists operator conversations with visible counts and bounded, filter-bound pages', async () => {
    const operations = new OperatorConsoleOperationsService({} as never, loadConfig({ DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1', SECRET_ENCRYPTION_KEY: '0'.repeat(64), WHATSAPP_ACCOUNT_ID: 'fixture-account', RUNTIME_BINDING_ID: 'fixture-runtime' }));
    const listChats = vi.fn(async () => [
      { chatId: 'old@g.us', chatDisplayName: 'Old trip', context: 'group', retired: true, lastMessageAt: new Date('2026-08-01') },
      { chatId: 'new@g.us', chatDisplayName: 'New trip', context: 'group', retired: false, lastMessageAt: new Date('2026-09-01') },
      { chatId: 'hidden@g.us', chatDisplayName: 'Diagnostic', context: 'group', retired: false }
    ]);
    const latestMessagePreviews = vi.fn(async () => [{ searchDocumentId: 'last', chatId: 'new@g.us', sentAt: '2026-09-01T18:42:00.000Z', authorName: 'Ana', text: 'See you tomorrow', type: 'chat' }]);
    const messageCountsByChat = vi.fn(async () => [{ chatId: 'old@g.us', count: 2 }, { chatId: 'new@g.us', count: 5 }]);
    const internals = operations as unknown as { resolveRuntimeContext(input: unknown): Promise<unknown>; chatArchiveForRuntime(context: unknown): unknown };
    vi.spyOn(operations, 'databaseStatus').mockResolvedValue({ ok: true } as never);
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({ runtimeBindingId: 'binding-a' });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue({ listChats, messageCountsByChat, latestMessagePreviews, conversationAvatarDataUrls: vi.fn(async () => new Map()) });
    const input = { runtimeBindingId: 'binding-a', status: 'all', pageSize: 1, since: '2026-07-01T00:00:00.000Z' };
    const first = await operations.chatArchiveChats(input);
    expect(first.items.map(item => item.id)).toEqual(['new@g.us']);
    expect(first.items[0]).toMatchObject({ lastMessage: { authorName: 'Ana', text: 'See you tomorrow' } });
    expect(latestMessagePreviews).toHaveBeenCalledWith(expect.objectContaining({ chatIds: ['new@g.us'], since: new Date(input.since) }));
    expect(first.pageInfo.hasNextPage).toBe(true);
    expect(messageCountsByChat).toHaveBeenCalledWith({ since: new Date(input.since) });
    expect(first).not.toHaveProperty('groupSummaries');
    const directory = await operations.chatArchiveChats({ ...input, includeGroupSummaries: 'true' });
    expect(directory.items.map(item => item.id)).toEqual(['new@g.us']);
    expect(directory.groupSummaries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'old@g.us', retired: true, messageCount: 2 }),
      expect.objectContaining({ id: 'new@g.us', retired: false, messageCount: 5 })
    ]));
    expect(directory.groupSummaries).toHaveLength(2);
    const next = await operations.chatArchiveChats({ ...input, cursor: first.pageInfo.nextCursor });
    expect(next.items.map(item => item.id)).toEqual(['old@g.us']);
    await expect(operations.chatArchiveChats({ ...input, cursor: first.pageInfo.nextCursor, status: 'retired' })).rejects.toThrow('Invalid archive page cursor');
    expect((await operations.chatArchiveChats({ ...input, chatId: 'old@g.us' })).items.map(item => item.id)).toEqual(['old@g.us']);
    expect((await operations.chatArchiveChats({ ...input, status: 'active' })).items.map(item => item.id)).toEqual(['new@g.us']);
  });

  it('locates a requested message or media page without walking intervening pages', async () => {
    const operations = new OperatorConsoleOperationsService({} as never, loadConfig({ DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1', SECRET_ENCRYPTION_KEY: '0'.repeat(64), WHATSAPP_ACCOUNT_ID: 'fixture-account', RUNTIME_BINDING_ID: 'fixture-runtime' }));
    const locatePage = vi.fn(async () => ({ schemaVersion: 1 as const, cursor: 'cursor-4', page: 4, pageCount: 4, snapshot: '2026-10-04T09:00:00.000Z' }));
    const internals = operations as unknown as { resolveRuntimeContext(input: unknown): Promise<unknown>; chatArchiveForRuntime(context: unknown): unknown };
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({ runtimeBindingId: 'binding-a' });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue({ locatePage });

    await expect(operations.chatArchivePageLocation({
      runtimeBindingId: 'binding-a', chatId: 'trip@g.us', section: 'media', page: '99', pageSize: '24',
      order: 'desc', query: 'cliff', since: '2026-10-01T00:00:00.000Z', until: '2026-10-05T00:00:00.000Z',
      snapshot: '2026-10-04T09:00:00.000Z'
    })).resolves.toMatchObject({ page: 4, pageCount: 4 });
    expect(locatePage).toHaveBeenCalledWith({
      chatId: 'trip@g.us', page: 99, pageSize: 24, order: 'desc', mediaOnly: true, query: 'cliff',
      since: new Date('2026-10-01T00:00:00.000Z'), until: new Date('2026-10-05T00:00:00.000Z'),
      snapshotAt: new Date('2026-10-04T09:00:00.000Z')
    });
  });

  it('reads pending delivery only for the selected sending account and conversation and reserves Retry for its operator', async () => {
    const createdAt = new Date();
    const base = { createdAt, providerMessageId: null, operatorRetrySafe: true, lastError: 'Refused' };
    const row = (status: string, operatorPrincipalId: string, requestId: string) => ({
      ...base, status, operatorPrincipalId, id: 'outbox-' + requestId,
      payloadJson: { kind: 'operator-message', operatorPrincipalId, requestId, content: { kind: 'text', text: 'Same text' } }
    });
    const db = { outboxMessage: { findMany: vi.fn(async ({ where }) => where.status === 'FAILED'
      ? [row('FAILED', 'operator', 'a'), row('FAILED', 'another-operator', 'b')]
      : where.status === 'SENT' ? [] : [row('PENDING', 'operator', 'c')]) } };
    const operations = new OperatorConsoleOperationsService(db as never, loadConfig({
      DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1',
      SECRET_ENCRYPTION_KEY: '0'.repeat(64), WHATSAPP_ACCOUNT_ID: 'fixture-account', RUNTIME_BINDING_ID: 'fixture-runtime'
    }));
    const internals = operations as unknown as { runtimeContextFromBody(input: unknown): Promise<unknown> };
    vi.spyOn(internals, 'runtimeContextFromBody').mockResolvedValue({ runtimeBindingId: 'sending-bot' });
    await expect(operations.operatorDelivery({ runtimeBindingId: 'sending-bot', chatId: '123@g.us', transcript: 'true' }, 'operator'))
      .resolves.toMatchObject([
        { requestId: 'c', text: 'Same text', status: 'pending', canRetry: false },
        { requestId: 'a', text: 'Same text', status: 'failed', canRetry: true, reason: 'Refused' },
        { requestId: 'b', text: 'Same text', status: 'failed', canRetry: false, reason: 'Refused' }
      ]);
    for (const [query] of db.outboxMessage.findMany.mock.calls) {
      expect(query.where).toMatchObject({ runtimeBindingId: 'sending-bot', chatId: { in: ['123@g.us'] }, operatorPrincipalId: { not: null } });
    }
    const failures = db.outboxMessage.findMany.mock.calls.find(([query]) => query.where.status === 'FAILED')?.[0];
    expect(failures).toMatchObject({ where: { createdAt: { gte: expect.any(Date) } }, take: 20 });
    expect(failures?.where.createdAt.gte.getTime()).toBeGreaterThanOrEqual(createdAt.getTime() - pendingMessageRetentionMs);
    expect(failures?.where.createdAt.gte.getTime()).toBeLessThanOrEqual(Date.now() - pendingMessageRetentionMs);
  });

  it('keeps bot-session direction and loads page avatars in the waap archive viewer', async () => {
    const recordedMessage = { id: 'stored-message-1', chatId: 'group@g.us', waMsgId: 'message-1', authorWid: null };
    const db = {
      botSetting: { findUnique: vi.fn(async () => null) },
      runtimeBinding: { findMany: vi.fn(async () => []) },
      waMessage: { findMany: vi.fn(async () => [recordedMessage]) },
      waMessageDelivery: { findMany: vi.fn(async () => [{ waMsgId: 'message-1', deliveredAt: new Date(), readAt: null }]) },
    };
    const operations = new OperatorConsoleOperationsService(db as never, loadConfig({ DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1', SECRET_ENCRYPTION_KEY: '0'.repeat(64), WHATSAPP_ACCOUNT_ID: 'fixture-account', RUNTIME_BINDING_ID: 'fixture-runtime' }));
    const archive = {
      listMessagePage: vi.fn(async () => ({
        items: [{ searchDocumentId: 'message-1' }],
        pageInfo: { asOf: '2026-10-10T18:00:00.000Z', nextCursor: null, hasNextPage: false, previousCursor: null, hasPreviousPage: false }
      })),
      getMessageDetails: vi.fn(async () => [{ searchDocumentId: 'message-1', waMessageId: recordedMessage.id, waMsgId: 'message-1', chatId: 'group@g.us', bodyText: 'Bot reply', fromMe: true, timestamp: new Date('2026-10-10T17:59:00.000Z'), messageType: 'text', media: [], mentions: [], reactions: [] }]),
      resolveMessageDocumentIds: vi.fn(async () => new Map()),
      listChats: vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Principal' }]),
      countMessages: vi.fn(async () => 1),
      avatarDataUrlsForMessages: vi.fn(async () => new Map([['bot', 'data:image/png;base64,aGVsbG8=']]))
    };
    const internals = operations as unknown as {
      resolveRuntimeContext(input: unknown): Promise<unknown>;
      chatArchiveForRuntime(context: unknown): unknown;
      chatArchiveAccessForRuntime(context: unknown): unknown;
    };
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({ runtimeBindingId: 'fixture-runtime' });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue(archive);
    vi.spyOn(internals, 'chatArchiveAccessForRuntime').mockReturnValue({});
    const exportAuthorizedMessages = vi.spyOn(ChatArchiveExportService.prototype, 'exportAuthorizedMessages')
      .mockResolvedValue({ filename: 'archive.html', mimeType: 'text/html; charset=utf-8', buffer: Buffer.from('<html/>'), messageCount: 1, chatTitle: 'Principal', format: 'html' });

    const since = '2026-10-10T17:59:00.000Z';
    const until = '2026-10-10T18:05:00.000Z';
    await operations.chatArchiveView({ runtimeBindingId: 'fixture-runtime', chatId: 'group@g.us',
      since, until, includeTimelineEvents: 'true' });

    expect(archive.listMessagePage).toHaveBeenCalledWith(expect.objectContaining({
      since: new Date(since), until: new Date(until), includeLiveArrivals: true
    }));
    expect(archive.getMessageDetails).toHaveBeenCalledWith({
      chatId: 'group@g.us', searchDocumentIds: ['message-1'], includeExpired: false,
      snapshotAt: new Date('2026-10-10T18:00:00.000Z'), stateAsOf: new Date('2026-10-10T18:00:00.000Z')
    });

    expect(db.waMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      runtimeBindingId: 'fixture-runtime', fromMe: true,
      OR: expect.arrayContaining([{ id: { in: [recordedMessage.id] } }]),
    }) }));
    expect(exportAuthorizedMessages).toHaveBeenCalledWith(expect.objectContaining({
      messages: expect.any(Array), avatarDataUrls: new Map([['bot', 'data:image/png;base64,aGVsbG8=']]),
      embeddedOwnMessageIds: new Set(['message-1']),
      operatorDelivery: new Map([['message-1', 'delivered']]),
    }));
    expect(archive.avatarDataUrlsForMessages).toHaveBeenCalledWith([expect.objectContaining({ searchDocumentId: 'message-1' })],
      { maxDataUrlCharacters: 2 * 1024 * 1024, prioritizeMessageOrder: true });
    expect(exportAuthorizedMessages.mock.calls[0]?.[0]).not.toHaveProperty('viewerIdentityIds');
  });

  it.each([
    { sendChat: 'group@g.us', chatId: 'group@g.us', acknowledged: false },
    { sendChat: '351900000001@c.us', chatId: '351900000001@s.whatsapp.net', acknowledged: true }
  ])('adds the album request ID to own photos in $chatId (acknowledged: $acknowledged)', async ({ sendChat, chatId, acknowledged }) => {
    const requestId = 'album-request';
    const parent = acknowledged ? 'PARENT' :
      `3EB0${createHash('sha256').update(`${chatId}\0${requestId}/album`).digest('hex').slice(0, 18).toUpperCase()}`;
    const photo = (id: string, fromMe: boolean, albumParentStanzaId?: string) => ({
      searchDocumentId: id, waMessageId: id, waMsgId: id, chatId, fromMe, albumParentStanzaId,
      timestamp: new Date('2026-10-10T18:00:00.000Z'), messageType: 'image', bodyText: '', mentions: [], reactions: []
    });
    const ownWid = '351910009999@s.whatsapp.net';
    const reacted = { ...photo('first', true, parent), reactions: [
      { sourceMessageId: 'own-reaction', reactorWid: ownWid, emoji: '👍', removed: false,
        timestamp: new Date('2026-10-10T18:00:01.000Z') },
      { sourceMessageId: 'someone-else', reactorWid: '351910008888@s.whatsapp.net', emoji: '❤️', removed: false,
        timestamp: new Date('2026-10-10T18:00:02.000Z') }
    ] };
    const details = [reacted, photo('second', true, parent), photo('received', false, parent),
      photo('phone', true, 'PHONE-PARENT'), { ...photo('quote', true), replyTo: { messageId: parent } }];
    const db = {
      $queryRaw: vi.fn(async () => []),
      jobRecord: { findMany: vi.fn(async () => []) },
      botSetting: { findUnique: vi.fn(async () => null) },
      runtimeBinding: { findMany: vi.fn(async () => [{ account: { wid: ownWid, identityId: null, identity: null }, whatsAppSession: { wid: ownWid } }]) },
      waMessage: { findMany: vi.fn(async () => details.filter(row => row.fromMe).map(row => ({ id: row.waMessageId,
        chatId, waMsgId: row.waMsgId, authorWid: null }))) },
      waMessageDelivery: { findMany: vi.fn(async () => []) },
      outboxMessage: { findMany: vi.fn(async () => [{ runtimeBindingId: 'sending-bot', chatId: sendChat,
        providerMessageId: acknowledged ? parent : null,
        payloadJson: { kind: 'operator-message', requestId, content: { kind: 'album', attachmentIds: ['a', 'b'] } }
      }]) }
    };
    const operations = new OperatorConsoleOperationsService(db as never, loadConfig({
      DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1',
      SECRET_ENCRYPTION_KEY: '0'.repeat(64), WHATSAPP_ACCOUNT_ID: 'fixture-account', RUNTIME_BINDING_ID: 'sending-bot'
    }));
    const archive = {
      listMessagePage: vi.fn(async () => ({ items: details, pageInfo: { asOf: '2026-10-10T18:00:00.000Z' } })),
      getMessageDetails: vi.fn(async () => details), resolveMessageDocumentIds: vi.fn(async () => new Map()),
      listChats: vi.fn(async () => []), countMessages: vi.fn(async () => details.length),
      avatarDataUrlsForMessages: vi.fn(async () => new Map())
    };
    const internals = operations as unknown as {
      resolveRuntimeContext(input: unknown): Promise<unknown>;
      chatArchiveForRuntime(context: unknown): unknown;
      chatArchiveAccessForRuntime(context: unknown): unknown;
    };
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({ runtimeBindingId: 'sending-bot' });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue(archive);
    vi.spyOn(internals, 'chatArchiveAccessForRuntime').mockReturnValue({});
    const aliases = vi.spyOn(IdentityAddressService.prototype, 'savedPrivateAddresses').mockResolvedValue([sendChat]);
    const exportMessages = vi.spyOn(ChatArchiveExportService.prototype, 'exportAuthorizedMessages').mockResolvedValue({
      filename: 'archive.html', mimeType: 'text/html; charset=utf-8', buffer: Buffer.from('<html/>'),
      messageCount: details.length, chatTitle: chatId, format: 'html'
    });
    try {
      await operations.chatArchiveView({ runtimeBindingId: 'sending-bot', viewerBindingId: 'sending-bot', chatId });
      const contexts = exportMessages.mock.lastCall?.[0].operatorMessageContexts;
      expect(contexts && [...contexts].filter(([, context]) => context.requestId).map(([id]) => id)).toEqual(['first', 'second']);
      expect(contexts?.get('first')).toMatchObject({ providerMessageId: 'first', providerKey: 'first', requestId });
      expect(exportMessages.mock.lastCall?.[0].operatorRowState?.get('first')?.ownReaction).toBe('👍');
      expect(exportMessages.mock.lastCall?.[0].operatorRowState?.get('second')?.ownReaction).toBeUndefined();
      expect(db.runtimeBinding.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { id: { in: ['sending-bot'] } } }));
      expect(contexts?.get('first')).not.toHaveProperty('albumParentStanzaId');
      expect(archive.getMessageDetails).toHaveBeenCalledWith(expect.objectContaining({ includeAlbumParents: true }));
      expect(db.outboxMessage.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: expect.objectContaining({
        runtimeBindingId: 'sending-bot', chatId: { in: expect.arrayContaining([sendChat, chatId]) }, operatorPrincipalId: { not: null }
      }) }));
    } finally {
      aliases.mockRestore();
      exportMessages.mockRestore();
    }
  });
});
