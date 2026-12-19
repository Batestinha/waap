import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AccountProfilePictureService } from '../src/platform/operatorConsole/accountProfilePicture';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { chooseArchiveAvatars } from '../src/platform/chatArchive/archiveAvatarChoice';

const ownWid = '351900000001@c.us';
const lid = '123@lid';
const avatar = (runtimeBindingId: string, wid: string, timestamp: number, storageKey: string | null, confirmedAbsent = false) => ({
  wid, runtimeBindingId, refreshedAt: new Date(timestamp), confirmedAbsent, storageKey,
  sha256: storageKey ? 'a'.repeat(64) : null, mimeType: storageKey ? 'image/jpeg' : null,
  binding: { account: { identityId: runtimeBindingId, wid: runtimeBindingId === 'own' ? ownWid : '351900000009@c.us' } }
});
const aliases = new Map([['person', [ownWid, lid]]]);
function selection(rows: ReturnType<typeof avatar>[]) {
  const findMany = vi.fn(async ({ where }: { where: { runtimeBindingId: string | { in: string[] }; wid: { in: string[] } } }) => {
    const filter = where.runtimeBindingId;
    return rows.filter(row => (typeof filter === 'string' ? filter === row.runtimeBindingId : filter.in.includes(row.runtimeBindingId))
      && where.wid.in.includes(row.wid));
  });
  return { waArchiveAvatar: { findMany } };
}

describe('archive avatar selection', () => {
  it('chooses the newest positive observation across verified addresses and allowed bindings in either row order', async () => {
    const rows = [
      avatar('one', lid, 3, 'new-photo'),
      avatar('two', ownWid, 2, 'old-photo'),
      avatar('one', '351900000001@s.whatsapp.net', 1, 'oldest-photo'),
      avatar('two', lid, 4, null),
      avatar('inaccessible', ownWid, 5, 'private-photo')
    ];
    for (const copies of [rows, [...rows].reverse()]) {
      const db = selection(copies);
      const map = await chooseArchiveAvatars(db as never, { in: ['one', 'two'] }, aliases);
      expect(map.get('person')?.storageKey).toBe('new-photo');
      expect(db.waArchiveAvatar.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
        runtimeBindingId: { in: ['one', 'two'] }, wid: { in: [ownWid, '351900000001@s.whatsapp.net', lid] }
      }) }));
    }
  });

  it('honors confirmed removal and a subsequently visible new picture', async () => {
    const rows = [avatar('one', lid, 1, 'old'), avatar('two', ownWid, 2, null, true)];
    expect((await chooseArchiveAvatars(selection(rows) as never, { in: ['one', 'two'] }, aliases)).get('person')).toBeUndefined();
    rows.push(avatar('one', ownWid, 3, 'new'));
    expect((await chooseArchiveAvatars(selection(rows) as never, { in: ['one', 'two'] }, aliases)).get('person')?.storageKey).toBe('new');
    expect((await chooseArchiveAvatars(selection(rows) as never, 'one', aliases)).get('person')?.storageKey).toBe('new');
  });

  it('projects the verified account’s own row, including a clear, even when newer copies exist', async () => {
    const other = avatar('two', lid, 3, 'old-copy');
    for (const [own, expected] of [[avatar('own', ownWid, 2, 'new-own'), 'new-own'],
      [avatar('own', ownWid, 2, null, true), undefined]] as const) {
      expect((await chooseArchiveAvatars(selection([other, own]) as never, { in: ['own', 'two'] }, aliases))
        .get('person')?.storageKey).toBe(expected);
      expect((await chooseArchiveAvatars(selection([other, own]) as never, 'two', aliases))
        .get('person')?.storageKey).toBe('old-copy');
    }
  });

  it('uses the same choice for conversation and stopped-account thumbnails', async () => {
    const db = { ...selection([avatar('one', lid, 3, 'new'), avatar('two', ownWid, 1, 'old')]),
      whatsAppAccount: { findUnique: vi.fn().mockResolvedValue({ wid: ownWid, identityId: 'person', runtimeBinding: { id: 'one' } }) },
      runtimeBinding: { findMany: vi.fn().mockResolvedValue([{ id: 'one' }, { id: 'two' }]) } };
    const resolution = { identityId: 'person', canonicalWid: ownWid };
    const identityAddresses = { resolvePersistedStableIdentities: vi.fn().mockResolvedValue([{ wid: ownWid, resolution }]),
      contactLookupAddresses: vi.fn().mockReturnValue([ownWid, lid]), privateArchiveChatIds: vi.fn().mockResolvedValue([lid]) };
    const buffer = Buffer.from('new thumbnail');
    const mediaStore = { read: vi.fn().mockResolvedValue(buffer), write: vi.fn(), delete: vi.fn() };
    const archive = new ChatArchiveService(db as never, 'account', { runtimeBindingId: 'one', mediaStore, identityAddresses });
    expect(await archive.forReadBindings(['one', 'two']).conversationAvatarDataUrls([ownWid]))
      .toEqual(new Map([[ownWid, `data:image/jpeg;base64,${buffer.toString('base64')}`]]));
    const profiles = new AccountProfilePictureService(db as never, mediaStore, identityAddresses);
    await expect(profiles.read('account')).resolves.toMatchObject({ buffer, etag: `"${'a'.repeat(64)}"` });
    expect(mediaStore.read.mock.calls).toEqual([['new'], ['new']]);
  });
});

describe('archive avatar refresh', () => {
  const makeArchive = (overrides = {}) => {
    const buffer = Buffer.from('same photo');
    const cached = { wid: ownWid, id: 'avatar', mimeType: 'image/jpeg',
      sha256: createHash('sha256').update(buffer).digest('hex'), refreshedAt: new Date(),
      confirmedAbsent: false, storageKey: 'a/avatar.bin', refreshRequestedAt: null, ...overrides };
    const db = { waArchiveAvatar: {
      findMany: vi.fn().mockResolvedValue([{ wid: cached.wid }]),
      findUnique: vi.fn().mockResolvedValue(cached), updateMany: vi.fn().mockResolvedValue({ count: 1 })
    }, $executeRaw: vi.fn() };
    const mediaStore = { read: vi.fn(), write: vi.fn().mockResolvedValue('new-key'), delete: vi.fn().mockResolvedValue(undefined) };
    const identityAddresses = { resolvePersistedStableIdentities: vi.fn().mockResolvedValue([{ wid: lid, resolution: { addressBookWid: ownWid } }]),
      contactLookupAddresses: vi.fn().mockReturnValue([ownWid, lid]) };
    const service = new ChatArchiveService(db as never, 'account', { runtimeBindingId: 'own', mediaStore, identityAddresses });
    return { cached, db, buffer, mediaStore, service };
  };

  it('does not download fresh rows without a request and reuses bytes after an unchanged refresh', async () => {
    const { db, buffer, service, mediaStore } = makeArchive();
    const download = vi.fn().mockResolvedValue({ mimeType: 'image/jpeg', buffer });
    await service.refreshAccountProfilePicture(ownWid, download);
    expect(download).not.toHaveBeenCalled();
    db.waArchiveAvatar.findUnique.mockResolvedValue({ id: 'avatar', refreshedAt: new Date(0),
      sha256: createHash('sha256').update(buffer).digest('hex'), confirmedAbsent: false, storageKey: 'a/avatar.bin' });
    await service.refreshAccountProfilePicture(ownWid, download);
    expect(mediaStore.write).not.toHaveBeenCalled();
    expect(db.waArchiveAvatar.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ storageKey: 'a/avatar.bin' })
    }));
  });

  it('forces a coalesced refresh for groups, people and the bot’s exact own address', async () => {
    const { db, service } = makeArchive();
    await service.requestChangedAvatar(lid, ownWid);
    await service.requestChangedAvatar(lid, ownWid);
    await service.requestChangedAvatar('100@g.us', ownWid);
    for (const [index, wid] of [ownWid, ownWid, '100@g.us'].entries()) {
      const [sql] = db.$executeRaw.mock.calls[index]!;
      expect(sql.values).toContain(wid);
      expect(sql.values).toContain(true);
      expect(sql.sql).toContain('"avatar"."refreshRequestedAt" IS NULL');
    }
  });

  it('honors the queue’s readiness, refreshes within the seven-day window and signals only a change', async () => {
    const { db, service, cached, mediaStore } = makeArchive({ refreshedAt: new Date(Date.now() - 60_000), refreshRequestedAt: new Date() });
    const read = vi.fn().mockResolvedValue({ status: 'found', mimeType: 'image/jpeg', buffer: Buffer.from('changed') });
    const changed = vi.fn();
    await service.refreshRequestedAvatars(read, () => false, changed);
    expect(read).not.toHaveBeenCalled();
    await service.refreshRequestedAvatars(read, () => true, changed);
    expect(read).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
    expect(db.waArchiveAvatar.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ storageKey: 'new-key', confirmedAbsent: false, refreshRequestedAt: null })
    }));
    expect(mediaStore.delete).toHaveBeenCalledWith(cached.storageKey);
  });

  it('preserves the photo on an unavailable read and stores a tombstone on removal', async () => {
    const { db, service, mediaStore, cached } = makeArchive({ refreshedAt: new Date(0), refreshRequestedAt: new Date() });
    const changed = vi.fn();
    await service.refreshRequestedAvatars(async () => ({ status: 'unavailable' }), () => true, changed);
    expect(db.waArchiveAvatar.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: { refreshAttemptedAt: expect.any(Date), refreshRequestedAt: null }
    }));
    expect(changed).not.toHaveBeenCalled();
    expect(mediaStore.delete).not.toHaveBeenCalled();

    await service.refreshRequestedAvatars(async () => ({ status: 'absent' }), () => true, changed);
    expect(db.waArchiveAvatar.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ storageKey: null, confirmedAbsent: true, refreshedAt: expect.any(Date) })
    }));
    expect(changed).toHaveBeenCalledOnce();
    expect(mediaStore.delete).toHaveBeenCalledWith(cached.storageKey);
  });

  it('uses the accepted picture or clear and skips startup repair when the own row is newer', async () => {
    const { db, service, mediaStore } = makeArchive({ refreshedAt: new Date(100) });
    await expect(service.storeAccountAvatar(ownWid, 'data:image/png;base64,QQ==', new Date(90))).resolves.toBe(false);
    expect(mediaStore.write).not.toHaveBeenCalled();
    await expect(service.storeAccountAvatar(ownWid, 'data:image/png;base64,QQ==', new Date(120))).resolves.toBe(true);
    expect(mediaStore.write).toHaveBeenCalledWith(expect.objectContaining({ buffer: Buffer.from('A') }));
    await expect(service.storeAccountAvatar(ownWid, null, new Date(130))).resolves.toBe(true);
    expect(db.waArchiveAvatar.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ storageKey: null, confirmedAbsent: true, refreshedAt: new Date(130) })
    }));
  });
});
