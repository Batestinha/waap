import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';

function service(db: Record<string, unknown>, read = vi.fn(async () => Buffer.from('RIFF'))) {
  return {
    read,
    archive: new ChatArchiveService({
      sensitiveMessageSuppression: { findMany: vi.fn(async () => []) },
      topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) },
      ...db
    } as never, 'runtime', { runtimeBindingId: 'runtime', mediaStore: { read } as never })
  };
}

describe('archived sticker media for plugins', () => {
  it('resolves an exact sticker message and retains archive visibility checks after a restart', async () => {
    const findFirst = vi.fn(async () => ({ id: 'm1' }));
    const { archive, read } = service({ waMessageMedia: { findFirst } });
    const visibleDownload = vi.spyOn(archive, 'getVisibleStickerDownload').mockResolvedValue(null);
    const now = new Date('2026-11-16T19:00:00Z');
    await expect(archive.getVisibleStickerMessageDownload('group@g.us', 'message-id', now)).resolves.toBeNull();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      runtimeBindingId: 'runtime', message: { is: { chatId: 'group@g.us', waMsgId: 'message-id', messageType: 'sticker' } }
    }) }));
    expect(visibleDownload).toHaveBeenCalledWith('group@g.us', 'm1', now);
    expect(read).not.toHaveBeenCalled();
    visibleDownload.mockResolvedValue({ media: { mimeType: 'image/webp' }, chatId: 'group@g.us', messageId: 'message-id', buffer: Buffer.from('RIFF') } as never);
    await expect(archive.getVisibleStickerMessageDownload('group@g.us', 'message-id', now)).resolves.toMatchObject({ buffer: Buffer.from('RIFF') });
  });

  it('lists only stored, visible sticker media of one chat, paged by media id', async () => {
    const now = new Date('2026-11-01T00:00:00Z');
    const timestamp = new Date('2026-09-01T10:00:00Z');
    const findMany = vi.fn(async () => [{
      id: 'm2', mimeType: 'image/webp', sizeBytes: 1234, sha256: 'abc',
      message: { waMsgId: 'false_group@g.us_S2_a@lid', chatId: 'group@g.us', timestamp, fromMe: false }
    }]);
    const { archive } = service({ waMessageMedia: { findMany } });
    await expect(archive.listVisibleStickerMedia({ chatId: 'group@g.us', afterMediaId: 'm1', limit: 50, now })).resolves.toEqual([{
      mediaId: 'm2', messageId: 'false_group@g.us_S2_a@lid', chatId: 'group@g.us', timestamp, fromMe: false,
      mimeType: 'image/webp', sizeBytes: 1234, sha256: 'abc'
    }]);
    const query = (findMany.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(query.take).toBe(50);
    expect(query.orderBy).toEqual({ id: 'asc' });
    expect(query.where).toMatchObject({
      runtimeBindingId: 'runtime', redactedAt: null, storageKey: { not: null }, id: { gt: 'm1' },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
    });
    expect(query.where.message.is.AND[0]).toEqual({
      chatId: 'group@g.us', messageType: 'sticker',
      archiveDisposition: { notIn: ['technical_hidden', 'unsupported_diagnostic'] },
      searchDocument: { is: { redactedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } }
    });
  });

  it('excludes sensitive messages from the listing', async () => {
    const findMany = vi.fn(async () => []);
    const { archive } = service({
      waMessageMedia: { findMany },
      sensitiveMessageSuppression: { findMany: vi.fn(async () => [{ providerMessageId: 'OTP1' }]) }
    });
    await archive.listVisibleStickerMedia({ chatId: 'group@g.us', limit: 10 });
    const query = (findMany.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(JSON.stringify(query.where.message.is.AND[1])).toContain('OTP1');
  });

  it('downloads only a visible sticker of the requested chat', async () => {
    const owner = vi.fn(async (args: { where: { message?: unknown } }) => args.where.message ? null : {
      id: 'm1', waMessageId: 'parent', storageKey: 'runtime/m1', runtimeBindingId: 'runtime', mimeType: 'image/webp',
      filename: null, sizeBytes: 4, sha256: null, retentionClass: 'INDEFINITE', expiresAt: null, storedAt: new Date(),
      message: { chatId: 'group@g.us' }
    });
    const { archive, read } = service({
      waMessageMedia: { findFirst: owner },
      waMessageSearchDocument: { findFirst: vi.fn(async () => ({ id: 'doc' })) }
    });
    // Not a sticker of that chat: no file read.
    await expect(archive.getVisibleStickerDownload('group@g.us', 'm1')).resolves.toBeNull();
    expect(read).not.toHaveBeenCalled();
    owner.mockImplementation(async (args: { where: { message?: unknown } }) => args.where.message
      ? { message: { waMsgId: 'false_group@g.us_S1_a@lid' } } as never
      : { id: 'm1', waMessageId: 'parent', storageKey: 'runtime/m1', runtimeBindingId: 'runtime', mimeType: 'image/webp',
          filename: null, sizeBytes: 4, sha256: null, retentionClass: 'INDEFINITE', expiresAt: null, storedAt: new Date(),
          message: { chatId: 'group@g.us' } } as never);
    await expect(archive.getVisibleStickerDownload('group@g.us', 'm1')).resolves.toMatchObject({
      messageId: 'false_group@g.us_S1_a@lid', chatId: 'group@g.us', buffer: Buffer.from('RIFF')
    });
    expect((owner.mock.calls.at(-2) as unknown as [{ where: Record<string, unknown> }])[0].where).toMatchObject({
      id: 'm1', message: { is: { chatId: 'group@g.us', messageType: { in: ['sticker', 'sticker_pack'] } } }
    });
  });

  it('downloads a WebP that belongs to a sticker pack in the requested chat', async () => {
    const owner = vi.fn(async (args: { where: { message?: unknown } }) => args.where.message
      ? { message: { waMsgId: 'false_group@g.us_PACK_a@lid' } } as never
      : { id: 'pack-webp', waMessageId: 'parent', storageKey: 'runtime/pack-webp', runtimeBindingId: 'runtime', mimeType: 'image/webp',
          filename: 'a.webp', sizeBytes: 4, sha256: 'ab'.repeat(32), retentionClass: 'INDEFINITE', expiresAt: null, storedAt: new Date(),
          message: { chatId: 'group@g.us' } } as never);
    const { archive, read } = service({
      waMessageMedia: { findFirst: owner },
      waMessageSearchDocument: { findFirst: vi.fn(async () => ({ id: 'doc' })) }
    });
    await expect(archive.getVisibleStickerDownload('group@g.us', 'pack-webp')).resolves.toMatchObject({
      messageId: 'false_group@g.us_PACK_a@lid', chatId: 'group@g.us', buffer: Buffer.from('RIFF')
    });
    expect(read).toHaveBeenCalled();
    expect((owner.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where).toMatchObject({
      id: 'pack-webp', message: { is: { chatId: 'group@g.us', messageType: { in: ['sticker', 'sticker_pack'] } } }
    });
  });
});
