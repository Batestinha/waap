import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/platform/config/runtimeConfig';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
describe('shared operator archive browser', () => {
  it('lists operator conversations with visible counts and bounded, filter-bound pages', async () => {
    const operations = new OperatorConsoleOperationsService({} as never, loadConfig({ DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1', SECRET_ENCRYPTION_KEY: '0'.repeat(64), WHATSAPP_ACCOUNT_ID: 'fixture-account', RUNTIME_BINDING_ID: 'fixture-runtime' }));
    const listChats = vi.fn(async () => [
      { chatId: 'old@g.us', chatDisplayName: 'Old trip', context: 'group', retired: true, lastMessageAt: new Date('2026-08-01') },
      { chatId: 'new@g.us', chatDisplayName: 'New trip', context: 'group', retired: false, lastMessageAt: new Date('2026-09-01') },
      { chatId: 'hidden@g.us', chatDisplayName: 'Diagnostic', context: 'group', retired: false }
    ]);
    const messageCountsByChat = vi.fn(async () => [{ chatId: 'old@g.us', count: 2 }, { chatId: 'new@g.us', count: 5 }]);
    const internals = operations as unknown as { resolveRuntimeContext(input: unknown): Promise<unknown>; chatArchiveForRuntime(context: unknown): unknown };
    vi.spyOn(operations, 'databaseStatus').mockResolvedValue({ ok: true } as never);
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({ runtimeBindingId: 'binding-a' });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue({ listChats, messageCountsByChat });
    const input = { runtimeBindingId: 'binding-a', status: 'all', pageSize: 1, since: '2026-07-01T00:00:00.000Z' };
    const first = await operations.chatArchiveChats(input);
    expect(first.items.map(item => item.id)).toEqual(['new@g.us']);
    expect(first.pageInfo.hasNextPage).toBe(true);
    expect(messageCountsByChat).toHaveBeenCalledWith({ since: new Date(input.since) });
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

});
