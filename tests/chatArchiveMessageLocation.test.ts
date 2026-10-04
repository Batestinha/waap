import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';

describe('chat archive message locations', () => {
  it('resolves a quote target by its WhatsApp message ID inside the visible chat', async () => {
    const findFirst = vi.fn(async () => ({ id: 'search-document-id', paginationTimestamp: new Date('2026-10-04T10:00:00.000Z') }));
    const db = { waMessageSearchDocument: {
      findFirst,
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => [])
    } };
    const service = new ChatArchiveService(db as never, 'account', { runtimeBindingId: 'runtime' });
    const internals = service as unknown as { messageListWhere(input: unknown, options: unknown): Promise<unknown> };
    vi.spyOn(internals, 'messageListWhere').mockResolvedValue({ runtimeBindingId: 'runtime', chatId: 'chat' });

    await expect(service.locateMessagePage({ chatId: 'chat', messageId: 'quoted-wa-id', pageSize: 50 }))
      .resolves.toMatchObject({ messageId: 'search-document-id', page: 1, cursor: null });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [expect.anything(), { OR: [
        { id: 'quoted-wa-id' },
        { message: { is: { waMsgId: 'quoted-wa-id' } } }
      ] }] }
    }));
  });

  it('maps quote transport IDs to opaque archive document IDs in one bounded query', async () => {
    const findMany = vi.fn(async () => [
      { id: 'document-a', message: { waMsgId: 'wa-a' } },
      { id: 'document-b', message: { waMsgId: 'wa-b' } }
    ]);
    const service = new ChatArchiveService({ waMessageSearchDocument: { findMany } } as never, 'account', { runtimeBindingId: 'runtime' });
    const internals = service as unknown as { messageListWhere(input: unknown, options: unknown): Promise<unknown> };
    vi.spyOn(internals, 'messageListWhere').mockResolvedValue({ runtimeBindingId: 'runtime', chatId: 'chat' });

    const result = await service.resolveMessageDocumentIds({
      chatId: 'chat', waMsgIds: ['wa-a', 'wa-b', 'wa-a'], snapshotAt: new Date('2026-10-04T10:00:00.000Z')
    });
    expect([...result]).toEqual([['wa-a', 'document-a'], ['wa-b', 'document-b']]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [expect.anything(), { message: { is: { waMsgId: { in: ['wa-a', 'wa-b'] } } } }] }
    }));
  });
});
