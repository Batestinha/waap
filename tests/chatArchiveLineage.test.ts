import { describe, expect, it, vi } from 'vitest';
import { archiveLineage } from '../src/platform/chatArchive/chatArchiveLineage';

const T1 = new Date('2026-11-30T15:26:00Z');
const T2 = new Date('2026-12-01T12:30:00Z');

function db(transfers: Array<{ from: string; to: string; at: Date }>, ownedNow: Record<string, number>) {
  return {
    scopeAccountTransfer: { findMany: vi.fn(async () => transfers.map((transfer) => ({
      fromBindingId: transfer.from, toBindingId: transfer.to, fromAccountId: `acct-${transfer.from}`, appliedAt: transfer.at }))) },
    scope: { groupBy: vi.fn(async ({ where }: { where: { whatsAppAccountId: { in: string[] } } }) =>
      where.whatsAppAccountId.in.map((account) => ({ whatsAppAccountId: account, _count: { _all: ownedNow[account.replace('acct-', '')] ?? 0 } }))) },
    runtimeBinding: { findMany: vi.fn(async () => []) }
  };
}

describe('archive lineage (takeover = the predecessor\'s archive comes with it)', () => {
  it('is just the bot when nothing was ever moved', async () => {
    await expect(archiveLineage(db([], {}) as never, 'giz')).resolves.toEqual([{ runtimeBindingId: 'giz' }]);
  });

  it('gives GIZ the history MAG recorded before every community moved to GIZ', async () => {
    const moves = [
      { from: 'mag', to: 'giz', at: new Date('2026-11-30T15:20:00Z') },
      { from: 'mag', to: 'giz', at: T1 }
    ];
    await expect(archiveLineage(db(moves, { giz: 2, mag: 0 }) as never, 'giz')).resolves.toEqual([
      { runtimeBindingId: 'giz', from: T1 },
      { runtimeBindingId: 'mag', until: T1 }
    ]);
  });

  it('is not a takeover while the old bot still runs another community', async () => {
    const moves = [{ from: 'mag', to: 'giz', at: T1 }];
    await expect(archiveLineage(db(moves, { giz: 1, mag: 1 }) as never, 'giz')).resolves.toEqual([{ runtimeBindingId: 'giz' }]);
  });

  it('follows a bot coming back: MAG → GIZ → MAG', async () => {
    const moves = [
      { from: 'mag', to: 'giz', at: T1 },
      { from: 'giz', to: 'mag', at: T2 }
    ];
    await expect(archiveLineage(db(moves, { giz: 0, mag: 1 }) as never, 'mag')).resolves.toEqual([
      { runtimeBindingId: 'mag', from: T2 },
      { runtimeBindingId: 'giz', from: T1, until: T2 },
      { runtimeBindingId: 'mag', until: T1 }
    ]);
    // GIZ, now a worker, keeps what it inherited when it took over at T1.
    await expect(archiveLineage(db(moves, { giz: 0, mag: 1 }) as never, 'giz')).resolves.toEqual([
      { runtimeBindingId: 'giz', from: T1 },
      { runtimeBindingId: 'mag', until: T1 }
    ]);
  });
});

import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';

describe('archive reads follow the lineage', () => {
  const service = (lineage?: () => Promise<Array<{ runtimeBindingId: string; from?: Date; until?: Date }>>) =>
    new ChatArchiveService({} as never, 'acct-giz', { runtimeBindingId: 'giz', mediaStore: { read: async () => null } as never, ...(lineage ? { lineage } : {}) }) as unknown as {
      messageOwnerWhere(): Promise<unknown>; readBindingFilter(): unknown };

  it('reads only its own messages without a succession', async () => {
    await expect(service().messageOwnerWhere()).resolves.toEqual({ runtimeBindingId: 'giz' });
    await expect(service(async () => [{ runtimeBindingId: 'giz' }]).messageOwnerWhere()).resolves.toEqual({ runtimeBindingId: 'giz' });
  });

  it('takes group history from whoever was employer in each period, and private chats from every bot', async () => {
    const archive = service(async () => [{ runtimeBindingId: 'giz', from: T1 }, { runtimeBindingId: 'mag', until: T1 }]);
    await expect(archive.messageOwnerWhere()).resolves.toEqual({ OR: [
      { runtimeBindingId: { in: ['giz', 'mag'] }, NOT: { chatId: { endsWith: '@g.us' } } },
      { runtimeBindingId: 'giz', chatId: { endsWith: '@g.us' }, timestamp: { gte: T1 } },
      { runtimeBindingId: 'mag', chatId: { endsWith: '@g.us' }, timestamp: { lt: T1 } }
    ] });
    // Reads keyed by message or media (reactions, media, avatars) then cover both bots.
    expect(archive.readBindingFilter()).toEqual({ in: ['giz', 'mag'] });
  });
});
