import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { AccountProfilePictureService } from '../src/platform/operatorConsole/accountProfilePicture';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';

describe('account profile pictures', () => {
  it('reads a stopped account photo through persisted identity aliases within its runtime', async () => {
    const buffer = Buffer.from('thumbnail');
    const db = { whatsAppAccount: { findUnique: vi.fn().mockResolvedValue({ wid: '351900000001@c.us', identityId: 'identity-a', runtimeBinding: { id: 'runtime-a' } }) },
      waArchiveAvatar: { findMany: vi.fn().mockResolvedValue([{ storageKey: 'account-a/avatar.bin', mimeType: 'image/jpeg', sha256: 'a'.repeat(64) }]) } };
    const identities = { privateArchiveChatIds: vi.fn().mockResolvedValue(['123@lid']) };
    const store = { read: vi.fn().mockResolvedValue(buffer) };
    const picture = await new AccountProfilePictureService(db as unknown as PrismaClient, store, identities).read('account-a');
    expect(picture?.buffer).toEqual(buffer);
    expect(db.waArchiveAvatar.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ runtimeBindingId: 'runtime-a', wid: { in: ['351900000001@c.us', '123@lid'] } }) }));
  });
  it('falls back without reading unsafe image formats or another account runtime', async () => {
    const db = { whatsAppAccount: { findUnique: vi.fn().mockResolvedValue({ wid: 'a@c.us', identityId: null, runtimeBinding: { id: 'runtime-a' } }) },
      waArchiveAvatar: { findMany: vi.fn().mockResolvedValue([{ storageKey: 'avatar.bin', mimeType: 'image/svg+xml' }]) } };
    const store = { read: vi.fn() };
    expect(await new AccountProfilePictureService(db as unknown as PrismaClient, store).read('account-a')).toBeNull();
    expect(store.read).not.toHaveBeenCalled();
  });
  it('does not download or rewrite a fresh cached account picture', async () => {
    const db = { waArchiveAvatar: { findUnique: vi.fn().mockResolvedValue({ id: 'avatar', refreshedAt: new Date(), storageKey: 'a/avatar.bin' }), upsert: vi.fn() } };
    const download = vi.fn();
    const store = { read: vi.fn(), write: vi.fn(), delete: vi.fn() };
    await new ChatArchiveService(db as unknown as PrismaClient, 'account-a', { runtimeBindingId: 'runtime-a', mediaStore: store }).refreshAccountProfilePicture('a@c.us', download);
    expect(download).not.toHaveBeenCalled();
    expect(db.waArchiveAvatar.upsert).not.toHaveBeenCalled();
  });
  it('retains unchanged image bytes when refreshing an expired cache entry', async () => {
    const buffer = Buffer.from('same photo');
    const db = { waArchiveAvatar: { findUnique: vi.fn().mockResolvedValue({ id: 'avatar', mimeType: 'image/jpeg', sha256: createHash('sha256').update(buffer).digest('hex'), refreshedAt: new Date(0), storageKey: 'a/avatar.bin' }), upsert: vi.fn() } };
    const store = { read: vi.fn(), write: vi.fn(), delete: vi.fn() };
    await new ChatArchiveService(db as unknown as PrismaClient, 'account-a', { runtimeBindingId: 'runtime-a', mediaStore: store }).refreshAccountProfilePicture('a@c.us', vi.fn().mockResolvedValue({ mimeType: 'image/jpeg', buffer }));
    expect(store.write).not.toHaveBeenCalled();
    expect(db.waArchiveAvatar.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ storageKey: 'a/avatar.bin' }) }));
  });
});
