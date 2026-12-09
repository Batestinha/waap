import { describe, expect, it, vi } from 'vitest';
import { archiveLineage, archiveView, hiddenPrivateChats } from '../src/platform/chatArchive/chatArchiveLineage';

const T1 = new Date('2026-11-30T15:26:00Z');
const T2 = new Date('2026-12-01T12:30:00Z');

function db(transfers: Array<{ from: string; to: string; at: Date }>, ownedNow: Record<string, number>) {
  return {
    scopeAccountTransfer: { findMany: vi.fn(async () => transfers.map((transfer) => ({
      fromBindingId: transfer.from, toBindingId: transfer.to, fromAccountId: `acct-${transfer.from}`, appliedAt: transfer.at }))) },
    botProfile: { groupBy: vi.fn(async ({ where }: { where: { whatsAppAccountId: { in: string[] } } }) =>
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
  type View = { segments: Array<{ runtimeBindingId: string; from?: Date; until?: Date }>; extraBindings: string[]; primaryGroupChatIds: string[] };
  const service = (lineage?: () => Promise<View>) =>
    new ChatArchiveService({} as never, 'acct-giz', { runtimeBindingId: 'giz', mediaStore: { read: async () => null } as never, ...(lineage ? { lineage } : {}) }) as unknown as {
      messageOwnerWhere(): Promise<unknown>; readBindingFilter(): unknown };

  it('reads only its own messages without a succession', async () => {
    await expect(service().messageOwnerWhere()).resolves.toEqual({ runtimeBindingId: 'giz' });
    await expect(service(async () => ({ segments: [{ runtimeBindingId: 'giz' }], extraBindings: [], primaryGroupChatIds: [] })).messageOwnerWhere()).resolves.toEqual({ runtimeBindingId: 'giz' });
  });

  it('takes group history from whoever was employer in each period, and private chats from every bot', async () => {
    const archive = service(async () => ({ segments: [{ runtimeBindingId: 'giz', from: T1 }, { runtimeBindingId: 'mag', until: T1 }], extraBindings: [], primaryGroupChatIds: [] }));
    await expect(archive.messageOwnerWhere()).resolves.toEqual({ OR: [
      { runtimeBindingId: { in: ['giz', 'mag'] }, NOT: { chatId: { endsWith: '@g.us' } } },
      { runtimeBindingId: 'giz', chatId: { endsWith: '@g.us' }, timestamp: { gte: T1 } },
      { runtimeBindingId: 'mag', chatId: { endsWith: '@g.us' }, timestamp: { lt: T1 } }
    ] });
    // Reads keyed by message or media (reactions, media, avatars) then cover both bots.
    expect(archive.readBindingFilter()).toEqual({ in: ['giz', 'mag'] });
  });
});

describe('a crew shares one archive', () => {
  function crewDb() {
    return {
      ...db([{ from: 'mag', to: 'giz', at: T1 }], { giz: 2, mag: 0 }),
      botSetting: { findUnique: vi.fn(async () => ({ valueJson: { version: 1, crews: [
        { id: 'c1', employerBindingId: 'giz', createdAt: '', createdBy: '', workers: [{ bindingId: 'tb1', duties: ['standby'], addedAt: '', addedBy: '' }] }
      ] } })) },
      waChat: { findMany: vi.fn(async () => [{ chatId: 'tm@g.us' }, { chatId: 'tm@g.us' }, { chatId: 'solo@g.us' }]) }
    };
  }

  it('gives every member the employer chain plus the other members, the same view for employer and worker', async () => {
    const forEmployer = await archiveView(crewDb() as never, 'giz');
    const forWorker = await archiveView(crewDb() as never, 'tb1');
    expect(forEmployer).toEqual({
      segments: [{ runtimeBindingId: 'giz', from: T1 }, { runtimeBindingId: 'mag', until: T1 }],
      extraBindings: ['tb1'],
      primaryGroupChatIds: ['tm@g.us', 'solo@g.us']
    });
    expect(forWorker).toEqual(forEmployer);
  });

  it('opens the selected participant’s copy in Chats and keeps one employer copy in the shared archive', async () => {
    const employer = '10000000001@lid', worker = '10000000002@lid';
    const identities = [
      { runtimeBindingId: 'giz', wid: employer },
      { runtimeBindingId: 'tb1', wid: worker }
    ];
    const db = { ...crewDb(), $queryRaw: async (sql: TemplateStringsArray) => sql.join('?').includes('"authorWid"') ? identities : [] };
    const shared = await archiveView(db as never, 'tb1');
    const fromEmployer = await archiveView(db as never, 'giz', 'account');
    const fromWorker = await archiveView(db as never, 'tb1', 'account');
    const hidden = (view: typeof shared, id: string) => view.hiddenPrivateChats?.find(row => row.runtimeBindingId === id)?.chatIds ?? [];
    expect(hidden(shared, 'tb1')).toContain(employer);
    expect(hidden(shared, 'giz')).not.toContain(worker);
    expect(fromEmployer).toEqual(shared);
    expect(hidden(fromWorker, 'tb1')).not.toContain(employer);
    expect(hidden(fromWorker, 'giz')).toContain(worker);
    expect(fromWorker.segments).toEqual(shared.segments);
    expect(fromWorker.primaryGroupChatIds).toEqual(shared.primaryGroupChatIds);
  });

  it('reads a worker\'s group copies only for groups the employer chain never saw', async () => {
    const archive = new ChatArchiveService({} as never, 'acct-tb1', { runtimeBindingId: 'tb1', mediaStore: { read: async () => null } as never,
      lineage: async () => archiveView(crewDb() as never, 'tb1') }) as unknown as { messageOwnerWhere(): Promise<{ OR: unknown[] }> };
    const where = await archive.messageOwnerWhere();
    expect(where.OR).toContainEqual({ runtimeBindingId: { in: ['tb1'] }, chatId: { endsWith: '@g.us', notIn: ['tm@g.us', 'solo@g.us'] } });
    expect(where.OR).toContainEqual({ runtimeBindingId: { in: ['giz', 'mag', 'tb1'] }, NOT: { chatId: { endsWith: '@g.us' } } });
  });

  // 12-01: T&M's groups during MAG's WhatsApp restriction were seen by GIZ alone; the crew archive is one archive.
  it('adds a member\'s copies of messages the employer chain never stored, once, by chat and WhatsApp message id', async () => {
    const queryRaw = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      expect(sql).toContain("split_part(m.\"waMsgId\", '_', 3)");
      expect(values).toContainEqual(['tm@g.us', 'solo@g.us']);
      return [{ id: 'msg-only-tb1' }];
    });
    const view = await archiveView({ ...crewDb(), $queryRaw: queryRaw } as never, 'tb1');
    expect(view.gapFillMessageIds).toEqual(['msg-only-tb1']);
    // chain first ([giz, mag]), then the other bots in preference order ([tb1]).
    expect(queryRaw.mock.calls[0]!.slice(1)).toContainEqual(['tb1']);
    const archive = new ChatArchiveService({} as never, 'acct-tb1', { runtimeBindingId: 'tb1', mediaStore: { read: async () => null } as never,
      lineage: async () => view }) as unknown as { messageOwnerWhere(): Promise<{ OR: unknown[] }> };
    expect((await archive.messageOwnerWhere()).OR).toContainEqual({ waMessageId: { in: ['msg-only-tb1'] } });
    // Without raw SQL (or when it fails) the view keeps the period rule; it never takes the archive down.
    expect((await archiveView(crewDb() as never, 'tb1')).gapFillMessageIds).toBeUndefined();
    const failing = vi.fn(async () => { throw new Error('db down'); });
    expect((await archiveView({ ...crewDb(), $queryRaw: failing } as never, 'tb1')).gapFillMessageIds).toBeUndefined();
  });
});

describe('archive scope segments (a community moved away and back keeps its history)', () => {
  it('reads the other bot\'s copy of the community\'s groups for the period it owned them', async () => {
    const away = new Date('2026-11-30T15:26:47Z');
    const back = new Date('2026-12-01T13:57:45Z');
    const transfers = [
      { scopeId: 'tm', fromBindingId: 'mag', toBindingId: 'giz', fromAccountId: 'acct-mag', appliedAt: away },
      { scopeId: 'tm', fromBindingId: 'giz', toBindingId: 'mag', fromAccountId: 'acct-giz', appliedAt: back }
    ];
    const fake = {
      scopeAccountTransfer: { findMany: vi.fn(async () => transfers) },
      // GIZ keeps other communities, so it never succeeds as a whole bot.
      botProfile: {
        groupBy: vi.fn(async ({ where }: { where: { whatsAppAccountId: { in: string[] } } }) =>
          where.whatsAppAccountId.in.map((account) => ({ whatsAppAccountId: account, _count: { _all: account === 'acct-giz' ? 4 : 1 } }))),
        findMany: vi.fn(async () => [{ id: 'tm' }])
      },
      runtimeBinding: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => ({ whatsAppAccountId: 'acct-mag' })) },
      chatProfile: { findMany: vi.fn(async () => [{ group: { chatId: 'principal@g.us' } }, { group: { chatId: 'principal@g.us' } }, { group: { chatId: 'x@c.us' } }]) },
      botSetting: { findUnique: vi.fn(async () => null) },
      waChat: { findMany: vi.fn(async () => []) }
    };
    const view = await archiveView(fake as never, 'mag');
    expect(view.segments).toEqual([{ runtimeBindingId: 'mag' }]);
    expect(view.scopeSegments).toEqual([{ runtimeBindingId: 'giz', chatIds: ['principal@g.us'], from: away, until: back }]);
  });

  // 12-01 user: "no duplication is justified; perhaps the employer's": the MAG–GIZ private chat once, from MAG's side.
  it('keeps a private chat between two bots once, from the higher-ranked bot', () => {
    const identities = new Map([
      ['mag', new Set(['351999000101@c.us', '100000000000021@lid'])],
      ['giz', new Set(['351999000102@c.us', '100000000000022@lid'])],
      ['tb1', new Set(['351999000103@c.us'])]
    ]);
    expect(hiddenPrivateChats(['mag', 'giz', 'tb1'], identities)).toEqual([
      { runtimeBindingId: 'giz', chatIds: ['351999000101@c.us', '100000000000021@lid'] },
      { runtimeBindingId: 'tb1', chatIds: ['351999000101@c.us', '100000000000021@lid', '351999000102@c.us', '100000000000022@lid'] }
    ]);
    // A bot's chat with itself (its own number) is never hidden; one bot alone hides nothing.
    expect(hiddenPrivateChats(['mag'], identities)).toEqual([]);
  });

  it('reads the hidden private chats out of the lower-ranked bot only', async () => {
    const view = { segments: [{ runtimeBindingId: 'mag' }], extraBindings: ['giz'], primaryGroupChatIds: [],
      hiddenPrivateChats: [{ runtimeBindingId: 'giz', chatIds: ['100000000000021@lid'] }] };
    const archive = new ChatArchiveService({} as never, 'acct-mag', { runtimeBindingId: 'mag', mediaStore: { read: async () => null } as never,
      lineage: async () => view }) as unknown as { messageOwnerWhere(): Promise<{ OR: unknown[] }> };
    const where = await archive.messageOwnerWhere();
    expect(where.OR).toContainEqual({ runtimeBindingId: { in: ['mag'] }, NOT: { chatId: { endsWith: '@g.us' } } });
    expect(where.OR).toContainEqual({ runtimeBindingId: 'giz', NOT: { OR: [{ chatId: { endsWith: '@g.us' } }, { chatId: { in: ['100000000000021@lid'] } }] } });
  });
});
