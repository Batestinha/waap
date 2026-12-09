import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { browserArchivePage } from '../src/platform/chatArchive/chatArchiveBrowserPage';

describe('interactive archive binary boundary', () => {
  it('checks only the exact parent and never reads files for a suppressed or expired message', async () => {
    const now = new Date('2026-10-04T00:00:00Z');
    const file = { id: 'media', waMessageId: 'parent', storageKey: 'runtime/media', runtimeBindingId: 'runtime',
      mimeType: 'image/png', message: { chatId: 'group@g.us' }, storedAt: now, retentionClass: 'INDEFINITE' };
    const db = { waMessageMedia: { findFirst: vi.fn(async () => file) }, waMessageSearchDocument: { findFirst: vi.fn(async () => null) },
      sensitiveMessageSuppression: { findMany: vi.fn(async () => []) }, topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) } };
    const read = vi.fn(async () => Buffer.from('image'));
    const service = new ChatArchiveService(db as never, 'runtime', { runtimeBindingId: 'runtime', mediaStore: { read } as never });
    await expect(service.getMediaDownload('media', now)).resolves.toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(db.waMessageMedia.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'media', runtimeBindingId: { in: ['runtime'] }, redactedAt: null }) }));
    expect(db.waMessageSearchDocument.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: expect.arrayContaining([
      expect.objectContaining({ waMessageId: 'parent', runtimeBindingId: 'runtime', redactedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] })
    ]) } }));
    db.waMessageSearchDocument.findFirst.mockResolvedValue({ id: 'document' } as never);
    await expect(service.getMediaDownload('media', now)).resolves.toMatchObject({ buffer: Buffer.from('image') });
    expect(read).toHaveBeenCalledExactlyOnceWith('runtime/media');
  });
  it('does not query parent metadata for an absent attachment', async () => {
    const parent = vi.fn(); const read = vi.fn();
    const service = new ChatArchiveService({ waMessageMedia: { findFirst: vi.fn(async () => null) }, waMessageSearchDocument: { findFirst: parent } } as never,
      'runtime', { runtimeBindingId: 'runtime', mediaStore: { read } as never });
    await expect(service.getMediaDownload('missing')).resolves.toBeNull();
    expect(parent).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
  });
  it('includes retained attachment metadata in the page revision but never binary bytes', () => {
    const page = { schemaVersion: 1 as const, html: 'history' };
    const messages = [{ media: [{ id: 'retained', hasBinary: true, mimeType: 'image/jpeg', sizeBytes: 5 }, { id: 'expired', hasBinary: false }] }] as never;
    const first = browserArchivePage(page, messages);
    expect(first).toMatchObject({ media: [{ id: 'retained', mimeType: 'image/jpeg', sizeBytes: 5 }] });
    expect(browserArchivePage(page, messages, first.revision)).toEqual({ schemaVersion: 1, notModified: true, revision: first.revision });
    expect(browserArchivePage({ ...page, html: 'redacted' }, messages, first.revision)).toHaveProperty('html', 'redacted');
  });
});
