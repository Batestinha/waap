import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { recentComposerStickers } from '../src/platform/operatorConsole/recentComposerStickers';

describe('recent composer stickers', () => {
  it('returns accepted deliveries newest first and omits repeated or unavailable images', async () => {
    const findMany = vi.fn(async () => ['new', 'repeat', 'expired', 'alias', 'repeat', 'old'].map(attachmentId =>
      ({ payloadJson: { content: { attachmentId } } })));
    const attachments = vi.fn(async () => ['old', 'alias', 'new', 'repeat'].map(id =>
      ({ id, sha256: id === 'alias' ? 'repeat' : id, filename: id + '.webp', mimeType: 'image/webp', sizeBytes: 120 })));
    const db = { outboxMessage: { findMany }, operatorConsoleAttachment: { findMany: attachments } } as unknown as PrismaClient;
    const now = new Date('2026-12-19T10:00:00Z');

    const recent = await recentComposerStickers(db, 'account', 'operator', now);
    expect(recent.map(item => item.id)).toEqual(['new', 'repeat', 'old']);
    expect(recent[0]).not.toHaveProperty('sha256');
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ runtimeBindingId: 'account', operatorPrincipalId: 'operator', status: 'SENT' }),
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
    }));
    expect(attachments).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ runtimeBindingId: 'account', expiresAt: { gt: now }, mimeType: 'image/webp' }),
    }));
  });
});
