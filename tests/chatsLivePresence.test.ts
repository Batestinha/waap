import { MemoryGroupSnapshotCache } from '../src/platform/transport/groupSnapshotCache';
import { TransportRateLimitError } from '../src/platform/transport/transportErrors';
import { sendComposerPresence } from '../src/runtime/accountRuntime/composerPresence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPresenceStore } from '../src/platform/chatState/chatPresenceStore';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { readOpeningUnread } from '../src/platform/chatState/chatStateReads';
import type { Prisma, PrismaClient } from '@prisma/client';

afterEach(() => vi.useRealTimers());

it('deduplicates subscription attempts across opens, including overlapping calls and PN spellings', async () => {
  vi.useFakeTimers();
  const store = new ChatPresenceStore(vi.fn());
  const attempt = vi.fn(async () => { throw new Error('paced out'); });
  await Promise.all([
    store.subscribe(['123@c.us', '789@lid'], attempt),
    store.subscribe(['123@s.whatsapp.net'], attempt),
    store.subscribe(['789@lid'], attempt)
  ]);
  vi.advanceTimersByTime(599_999);
  await store.subscribe(['789@lid'], attempt);
  expect(attempt).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  await store.subscribe(['789@lid'], attempt);
  expect(attempt).toHaveBeenCalledTimes(2);
});

it('releases a reservation after a local pre-call refusal, then waits for another open', async () => {
  const store = new ChatPresenceStore(vi.fn());
  const attempt = vi.fn(async () => {}).mockRejectedValueOnce(new TransportRateLimitError({
    providerId: 'transport-governor', method: 'subscribeChatPresence', source: 'local_cooldown', outcome: 'not_attempted'
  }));
  await Promise.all([
    store.subscribe(['123@c.us', '789@lid'], attempt),
    store.subscribe(['789@lid'], attempt)
  ]);
  expect(attempt).toHaveBeenCalledTimes(1);
  await store.subscribe(['123@s.whatsapp.net', '789@lid'], attempt);
  await store.subscribe(['789@lid'], attempt);
  expect(attempt).toHaveBeenCalledTimes(2);
});

it('keeps the subscription reservation after a provider rate limit', async () => {
  const store = new ChatPresenceStore(vi.fn());
  const attempt = vi.fn(async () => { throw new TransportRateLimitError({
    providerId: 'whatsmeow', method: 'subscribeChatPresence', source: 'provider', outcome: 'not_attempted'
  }); });
  await store.subscribe(['789@lid'], attempt);
  await store.subscribe(['789@lid'], attempt);
  expect(attempt).toHaveBeenCalledTimes(1);
});

it('makes zero transport calls for group typing without cached send permission', async () => {
  const groupSnapshots = new MemoryGroupSnapshotCache();
  const transport = { getGroupCapabilities: vi.fn(), operateChat: vi.fn() };
  const input = {
    config: { WHATSAPP_ACCOUNT_ID: 'account' }, groupSnapshots, transport,
    identityAddresses: { resolvePersistedStableIdentities: vi.fn() }
  };
  await sendComposerPresence(input, '123@g.us', 'typing');
  expect(transport.getGroupCapabilities).not.toHaveBeenCalled();
  expect(transport.operateChat).not.toHaveBeenCalled();
  await groupSnapshots.set('account', 'getGroupCapabilities', '123@g.us', { canSend: true }, Date.now());
  await sendComposerPresence(input, '123@g.us', 'typing');
  expect(transport.getGroupCapabilities).not.toHaveBeenCalled();
  expect(transport.operateChat).toHaveBeenCalledExactlyOnceWith('123@g.us', { kind: 'typing' });
});

it('expires incoming activity after 25 seconds and immediately handles paused', () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const store = new ChatPresenceStore(publish);
  const event = { chatId: '123@c.us', participant: '123@c.us' };
  const chat = ['123@s.whatsapp.net'];
  store.observe({ ...event, kind: 'online' });
  store.observe({ ...event, kind: 'typing' });
  vi.advanceTimersByTime(24_999);
  expect(store.read(chat).map(value => value.kind)).toEqual(['typing', 'online']);
  vi.advanceTimersByTime(1);
  expect(store.read(chat).map(value => value.kind)).toEqual(['online']);
  expect(publish.mock.calls).toEqual([[chat[0]], [chat[0]], [chat[0]]]);
  store.observe({ ...event, kind: 'recording' });
  store.observe({ ...event, kind: 'paused' });
  expect(store.read(chat).map(value => value.kind)).toEqual(['online']);
  store.observe({ ...event, kind: 'offline' });
  expect(store.read(chat)).toEqual([]);
});

function operations() {
  const marker = new Date('2026-12-18T12:00:00Z');
  const db = {
    $queryRaw: vi.fn().mockResolvedValue([{ marker, count: 0 }]),
    groupRegistry: { findMany: vi.fn().mockResolvedValue([{ runtimeBindingId: 'sender' }]), findUnique: vi.fn().mockResolvedValue(null) },
    waMessageSearchDocument: { findFirst: vi.fn().mockResolvedValue(null) },
    waMessage: { findMany: vi.fn().mockResolvedValue([{ chatId: '123@g.us' }]) }
  };
  const bridge = vi.fn().mockResolvedValue([]);
  const service: OperatorConsoleOperationsService = Object.assign(Object.create(OperatorConsoleOperationsService.prototype), {
    db, crewInboxEventBindings: vi.fn().mockResolvedValue(['sender']), executeRuntimeBridgeActionForBinding: bridge
  });
  return { db, bridge, service };
}

describe('authorised chat reads', () => {
  const target = { crewId: 'crew', chatId: '123@g.us', runtimeBindingId: 'sender' };

  it('only subscribes to an authorised private chat and uses a separate read', async () => {
    const { service, bridge } = operations();
    await expect(service.operatorChatPresence({ ...target, runtimeBindingId: 'other', chatId: '123@lid' }, true))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service.operatorChatPresence(target, true)).rejects.toMatchObject({ statusCode: 400 });
    expect(bridge).not.toHaveBeenCalled();
    await service.operatorChatPresence({ ...target, chatId: '123@lid' }, true);
    expect(bridge.mock.calls[0]?.slice(0, 3)).toEqual(['operator.presenceSubscribe', { chatId: '123@lid' }, 'sender']);
    await service.operatorChatPresence(target);
    expect(bridge.mock.calls[1]?.slice(0, 3)).toEqual(['operator.presenceRead', { chatId: '123@g.us' }, 'sender']);
  });

  it('opening a chat only selects the stored read marker and does not call the runtime', async () => {
    const { db, service, bridge } = operations();
    await expect(service.operatorOpeningUnread(target)).resolves.toEqual({ members: [], unread: null });
    expect(bridge).not.toHaveBeenCalled();
    const sql = (db.$queryRaw.mock.calls[0]?.[0] as TemplateStringsArray).join(' ');
    expect(sql).toContain('SELECT');
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/u);
  });

  it('locates the unread anchor through the archive even when it is on an older page', async () => {
    const { db, service, bridge } = operations();
    const marker = '2026-12-18T12:00:00.000Z';
    const page = { messageId: 'anchor', page: 2, cursor: 'older', snapshot: marker };
    const locateMessagePage = vi.fn().mockResolvedValue(page);
    Object.assign(service, {
      resolveCrewInbox: vi.fn().mockResolvedValue({ context: { runtimeBindingId: 'leader' } }),
      chatArchiveForRuntime: vi.fn().mockReturnValue({ locateMessagePage })
    });
    db.$queryRaw.mockResolvedValue([{ marker: new Date(marker), count: 60 }]);
    db.waMessageSearchDocument.findFirst.mockResolvedValue({ message: { waMsgId: 'first-unread' } });
    await expect(service.operatorOpeningUnread(target)).resolves.toEqual({
      members: [], unread: { marker, count: 60, archiveBindingId: 'leader', page }
    });
    expect(locateMessagePage).toHaveBeenCalledWith({ chatId: target.chatId, messageId: 'first-unread', pageSize: 50, order: 'desc' });
    expect(bridge).not.toHaveBeenCalled();
  });

  it('locates private unread in the authorised sender’s account archive', async () => {
    const chatId = '123@lid';
    const marker = '2026-12-18T12:00:00.000Z';
    const page = { messageId: 'private-anchor', page: 1, cursor: null, snapshot: marker };
    const locateMessagePage = vi.fn().mockResolvedValue(page);
    const chatArchiveForRuntime = vi.fn().mockReturnValue({ locateMessagePage });
    const db = {
      $queryRaw: vi.fn().mockImplementationOnce((_query: TemplateStringsArray, tables: Prisma.Sql) =>
        tables.values.map(table_name => ({ table_name }))).mockResolvedValueOnce([{ marker: new Date(marker), count: 2 }]),
      crewRoster: { findUnique: vi.fn().mockResolvedValue({ valueJson: { crews: [
        { id: 'crew', employerBindingId: 'leader', workers: [{ bindingId: 'sender' }] }
      ] } }) },
      runtimeBinding: { findUnique: vi.fn(async ({ where: { id } }) =>
        ({ id, whatsAppSessionId: `${id}-session`, whatsAppAccountId: `${id}-account` })) },
      waIdentity: { findMany: vi.fn().mockResolvedValue([]) },
      waMessageSearchDocument: { findFirst: vi.fn().mockResolvedValue({ message: { waMsgId: 'private-unread' } }) }
    };
    const service: OperatorConsoleOperationsService = Object.assign(Object.create(OperatorConsoleOperationsService.prototype), {
      db, chatArchiveForRuntime
    });
    await expect(service.operatorOpeningUnread({ ...target, chatId })).resolves.toEqual({
      members: [], unread: { marker, count: 2, archiveBindingId: 'sender', page }
    });
    expect(chatArchiveForRuntime).toHaveBeenCalledWith({
      runtimeBindingId: 'sender', whatsAppSessionId: 'sender-session', whatsAppAccountId: 'sender-account'
    }, 'account');
    expect(locateMessagePage).toHaveBeenCalledWith({ chatId, messageId: 'private-unread', pageSize: 50, order: 'desc' });
  });

  it('suppresses an incoming notice for a muted account and chat', async () => {
    const { db, service, bridge } = operations();
    db.$queryRaw.mockResolvedValue([{ id: target.chatId, markedUnread: null, archived: null, pinned: null,
      muted: true, mutedUntil: new Date(Date.now() + 60_000) }]);
    await expect(service.operatorIncomingNotice({ crewId: target.crewId, bindingId: 'sender', chatId: target.chatId,
      after: new Date().toISOString() })).resolves.toEqual([]);
    expect(bridge).not.toHaveBeenCalled();
  });

  it.each([
    { marker: new Date('2026-12-18T12:00:00Z'), count: 2, expected: { marker: '2026-12-18T12:00:00.000Z', count: 2 } },
    { marker: new Date('2026-12-18T12:00:00Z'), count: 0, expected: undefined },
    { marker: null, count: null, expected: undefined }
  ])('only provides a divider for positive known unread ($count)', async ({ marker, count, expected }) => {
    const db = { $queryRaw: vi.fn().mockResolvedValue([{ marker, count }]) };
    await expect(readOpeningUnread(db as unknown as PrismaClient, { bindingId: 'sender', chatId: target.chatId, aliases: [] }))
      .resolves.toEqual(expected);
  });
});
