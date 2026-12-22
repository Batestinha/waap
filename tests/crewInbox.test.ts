import { crewInbox } from '../src/platform/governance/units/crewInbox';
import { InboxContactBlocks, readInboxOrganization } from '../src/platform/operatorConsole/inboxOrganization';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsoleChat, CrewChats } from '../src/platform/governance/units/crewConsole';

const crewChatsMock = vi.fn();
vi.mock('../src/platform/governance/units/crewConsole', () => ({ crewChats: (...args: unknown[]) => crewChatsMock(...args) }));

const cell = (present: boolean, acts = present, departure: 'left' | 'removed' | 'dismantled' | null = null) =>
  ({ present, standsAside: false, acts, profile: present ? { id: 'walk', name: 'Walking club', follows: false } : null, departure });
const chat = (chatId: string, displayName: string, extra: Partial<ConsoleChat> = {}): ConsoleChat => ({
  chatId, displayName, origin: 'GOVERNOR_DERIVED', members: 10, cells: { mag: cell(true), giz: cell(true, false) },
  former: false, dismantled: null, fixture: { fixture: false, reason: null, source: null }, ...extra
});
const person = (chatId: string, name: string, aliases: string[] = [], contexts = 1) => ({ identityId: `id-${name}`, savedBy: [], privateInboundTo: [],
  chatId, aliases, name, units: [], asked: false,
  cells: { mag: { standsAside: false, contexts: Array.from({ length: contexts }, () => ({ source: 'PRIVATE' as const, label: 'x', botProfileId: 'p', unitId: 'u' })) },
    giz: { standsAside: false, contexts: [] } } });

function base(): CrewChats {
  return {
    crewId: 'crew-1',
    bots: [{ bindingId: 'mag', name: 'MAG', standing: 'employer' }, { bindingId: 'giz', name: 'GIZ', standing: 'worker' }],
    communities: [{ id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', rootChatId: 'root@g.us', members: 40, profilesPerBot: {}, fixture: false,
      chats: [chat('root@g.us', 'Walking club', { origin: 'ROOT' }), chat('ann@g.us', 'Announcements'), chat('sat@g.us', 'Saturday walks'),
        chat('old@g.us', 'Old trip', { former: true, cells: { mag: cell(false, false, 'removed'), giz: cell(false, false) } })] }],
    groups: [chat('book@g.us', 'Book club', { origin: 'DIRECT', members: 4 }),
      chat('ev@g.us', 'Winter walks', { former: true, dismantled: { at: '2026-12-01T10:00:00.000Z', bindingId: 'mag', via: 'group' },
        cells: { mag: cell(false, false, 'dismantled'), giz: cell(false, false, 'left') } }),
      chat('photo@g.us', 'Photo corner', { former: true, dismantled: { at: '2026-12-02T10:00:00.000Z', bindingId: 'mag', via: 'group' },
        cells: { mag: cell(false, false, 'dismantled'), giz: cell(false, false) } })],
    people: { total: 3, rows: [person('351910000001@s.whatsapp.net', 'Ana', ['1234@lid']), person('351910000002@s.whatsapp.net', 'Rui'),
      person('351910000003@s.whatsapp.net', 'Zé', [], 0)] }
  };
}

const archiveChats = [
  { chatId: 'sat@g.us', private: false, title: 'Saturday walks', retired: false, lastMessageAt: '2026-12-11T11:00:00.000Z', messageCount: 50 },
  { chatId: 'book@g.us', private: false, title: 'Book club', retired: false, lastMessageAt: '2026-12-09T11:00:00.000Z', messageCount: 5 },
  // Ana's chat is archived under her @lid alias.
  { chatId: '1234@lid', private: true, title: 'Ana', retired: false, lastMessageAt: '2026-12-10T11:00:00.000Z', messageCount: 7 },
  // Nobody else claims these: a stranger's private chat and a group the crew stopped tracking.
  { chatId: '999@s.whatsapp.net', private: true, title: 'Stranger', retired: false, lastMessageAt: '2026-12-08T11:00:00.000Z', messageCount: 1 },
  { chatId: 'gone@g.us', private: false, title: 'Gone group', retired: true, lastMessageAt: '2026-11-01T11:00:00.000Z', messageCount: 3 }
];

function deps(relations = vi.fn(async () => [{ pluginId: 'gov', label: 'Retired', chatId: 'ev@g.us', formerParentId: 'root@g.us' }])) {
  return {
    relations,
    archive: {
      chats: vi.fn(async () => archiveChats),
      previews: vi.fn(async (ids: string[]) => new Map(ids.map(id => [id, { sentAt: '2026-12-11T11:00:00.000Z', authorName: 'A', text: `last in ${id}`, type: 'chat' }]))),
      avatars: vi.fn(async (ids: string[]) => new Map(ids.filter(id => id === 'book@g.us').map(id => [id, 'data:image/png;base64,AA'])))
    }
  };
}

function dbFixtures() {
  return {
    $queryRaw: vi.fn(async () => []),
    waChat: { findMany: vi.fn(async () => [{ runtimeBindingId: 'giz', chatId: '1234@lid' }, { runtimeBindingId: 'mag', chatId: '351910000002@s.whatsapp.net' }]) },
    groupCommunityMetadata: { findMany: vi.fn(async () => [{ group: { chatId: 'ann@g.us' } }]) },
    dismantledChat: { findMany: vi.fn(async () => [
      { chatId: 'ev@g.us', formerParentChatId: 'root@g.us', formerUnitId: 'u-walk', formerRelationOwner: 'gov', dismantledAt: new Date('2026-12-01T10:00:00.000Z') },
      { chatId: 'photo@g.us', formerParentChatId: null, formerUnitId: 'u-walk', formerRelationOwner: null, dismantledAt: new Date('2026-12-02T10:00:00.000Z') }]) },
    groupRegistry: { findMany: vi.fn(async () => [{ chatId: 'ign@g.us', displayName: 'Spam group', runtimeBindingId: 'mag' }]) }
  };
}

function db() { return dbFixtures() as never; }

describe('crew.inbox', () => {
  beforeEach(() => { crewChatsMock.mockReset(); crewChatsMock.mockResolvedValue(base()); });

  it('restricts focus, counts and previews to the unit before paging', async () => {
    const dependencies = deps();
    const inbox = await crewInbox(db(), { crewId: 'crew-1', chatId: 'root@g.us', pageSize: 1 }, {
      ...dependencies, scope: { bindings: ['mag', 'giz'], active: ['giz'], includes: row => row.id === 'book@g.us' }
    });
    expect(inbox.focus).toBeFalsy();
    expect(inbox.total).toBe(1);
    expect(inbox.items).toMatchObject([{ type: 'chat', chat: { id: 'book@g.us', bots: [{ bindingId: 'giz' }] } }]);
    expect(inbox.bots.map(bot => bot.bindingId)).toEqual(['giz']);
    expect(dependencies.archive.previews.mock.calls.flat(2)).not.toContain('sat@g.us');
  });

  it('includes the full focused directory and previews even when filtered off the sidebar', async () => {
    const inbox = await crewInbox(db(), { crewId: 'crew-1', chatId: 'root@g.us', filter: 'people', pageSize: 1 }, deps(vi.fn(async () => [])));
    expect(inbox.items.every(row => row.type === 'chat')).toBe(true);
    const block = inbox.focus?.community;
    expect(block?.children.find(chat => chat.id === 'sat@g.us')?.lastMessage?.text).toBe('last in sat@g.us');
    expect(block?.former.map(row => row.label)).toEqual(['Former groups']);
    expect(block?.former[0]?.chats).toHaveLength(3);
  });

  it('nests a community: root, groups with roles, and former groups by why they left', async () => {
    const inbox = await crewInbox(db(), { crewId: 'crew-1' }, deps());
    const block = inbox.items.find(item => item.type === 'community');
    expect(block?.type).toBe('community');
    if (block?.type !== 'community') return;
    expect(block.community.root).toMatchObject({ id: 'root@g.us', kind: 'community', role: 'root', members: 40, unitId: 'u-walk' });
    expect(block.community.children.map(child => [child.id, child.role])).toEqual(expect.arrayContaining([['ann@g.us', 'announcement'], ['sat@g.us', 'linked']]));
    // A plugin's reading of a dismantled group keeps it under the community, with the plugin's label.
    expect(block.community.former.map(group => [group.label, group.pluginId, group.chats.map(c => c.id).sort()])).toEqual(expect.arrayContaining([
      ['Retired', 'gov', ['ev@g.us']], ['Former groups', undefined, ['old@g.us', 'photo@g.us']]]));
    const retired = block.community.former.find(group => group.label === 'Retired')!.chats[0]!;
    expect(retired.annotations).toEqual([{ pluginId: 'gov', label: 'Retired', state: 'retired' }]);
    // Nothing nested appears again as a standalone group.
    const standalone = inbox.items.flatMap(item => item.type === 'chat' ? [item.chat.id] : []);
    expect(standalone).not.toContain('ev@g.us');
    expect(standalone).not.toContain('photo@g.us');
  });

  it('takes unread, settings and ticks from the default reader of each chat in the crew', async () => {
    const archive = deps();
    const facts = vi.fn(async (chats: Array<{ chatId: string; bindingId: string }>) =>
      new Map(chats.map(chat => [chat.chatId, { unreadCount: chat.bindingId === 'giz' ? 7 : 2 }])));
    const inbox = await crewInbox(db(), { crewId: 'crew-1', fixtures: 'both', when: 'both', chatId: 'old@g.us' }, {
      ...archive, archive: { ...archive.archive, accountFacts: facts }
    });
    const requested = facts.mock.calls[0]![0];
    expect(requested).toEqual(expect.arrayContaining([
      expect.objectContaining({ chatId: '351910000001@s.whatsapp.net', bindingId: 'giz', aliases: ['1234@lid'] }),
      expect.objectContaining({ chatId: 'book@g.us', bindingId: 'mag' }),
      expect.objectContaining({ chatId: 'old@g.us', bindingId: 'mag' }),
      expect.objectContaining({ chatId: '351910000003@s.whatsapp.net', bindingId: 'mag' })
    ]));
    expect(inbox.items).toContainEqual(expect.objectContaining({ chat: expect.objectContaining({
      id: '351910000001@s.whatsapp.net', unreadCount: 7
    }) }));
  });

  it('keeps private history per bot and lists contacts without history once', async () => {
    const d = deps();
    const chats = async () => [
      ...archiveChats.filter(c => c.chatId !== '1234@lid'),
      ...['mag', 'giz'].map((threadBindingId, i) => ({ ...archiveChats[2]!, threadBindingId, messageCount: i + 2 }))
    ];
    const inbox = await crewInbox(db(), { crewId: 'crew-1', filter: 'people' }, { ...d, archive: { ...d.archive, chats } });
    const people = inbox.items.flatMap(item => item.type === 'chat' ? [item.chat] : []);
    expect(people.filter(p => p.title === 'Zé')).toHaveLength(1);
    const ana = people.filter(p => p.title === 'Ana');
    expect(ana).toHaveLength(2);
    for (const [i, id] of ['mag', 'giz'].entries()) {
      expect(ana.find(p => p.threadBindingId === id)).toMatchObject({
        defaultSender: id, messageCount: i + 2, lastMessage: { text: 'last in ' + id + '|1234@lid' }
      });
    }
  });

  it('lists every person, with or without messages, matching archived chats by alias', async () => {
    const inbox = await crewInbox(db(), { crewId: 'crew-1', filter: 'people', sort: 'az' }, deps());
    const people = inbox.items.flatMap(item => item.type === 'chat' ? [item.chat] : []);
    expect(people.map(chat => chat.title)).toEqual(['Ana', 'Rui', 'Stranger', 'Zé']);
    const ana = people.find(chat => chat.title === 'Ana')!;
    expect(ana).toMatchObject({ messageCount: 7, lastMessageAt: '2026-12-10T11:00:00.000Z', phone: '+351910000001', aliases: ['1234@lid'], defaultSender: 'giz' });
    expect(ana.lastMessage?.text).toBe('last in 1234@lid');
    expect(people.find(chat => chat.title === 'Zé')).toMatchObject({ messageCount: 0, lastMessageAt: null });
    const stranger = people.find(chat => chat.title === 'Stranger')!;
    expect(stranger).toMatchObject({ id: '999@s.whatsapp.net', messageCount: 1 });
    expect(stranger.phone).toBeUndefined();
  });

  it('sorts by activity with silent chats last, and keeps ignored groups out unless asked', async () => {
    const inbox = await crewInbox(db(), { crewId: 'crew-1', sort: 'recent' }, deps());
    const order = inbox.items.map(item => item.type === 'community' ? item.community.root.title : item.chat.title);
    expect(order.slice(0, 4)).toEqual(['Walking club', 'Ana', 'Book club', 'Stranger']);
    expect(order.indexOf('Zé')).toBeGreaterThan(order.indexOf('Gone group'));
    expect(order).not.toContain('Spam group');
    const ignored = await crewInbox(db(), { crewId: 'crew-1', state: 'ignored' }, deps());
    expect(ignored.items.map(item => item.type === 'chat' ? item.chat.title : '')).toEqual(['Spam group']);
  });

  it('pages with a cursor and enriches only what is shown, plus the focused chat', async () => {
    const archive = deps();
    const first = await crewInbox(db(), { crewId: 'crew-1', filter: 'people', sort: 'az', pageSize: 2, chatId: '351910000003@s.whatsapp.net' }, archive);
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBe('o2');
    expect(first.total).toBe(4);
    expect(first.focus?.chat.title).toBe('Zé');
    const second = await crewInbox(db(), { crewId: 'crew-1', filter: 'people', sort: 'az', pageSize: 2, cursor: first.nextCursor! }, deps());
    expect(second.items.map(item => item.type === 'chat' ? item.chat.title : '')).toEqual(['Stranger', 'Zé']);
    expect(second.nextCursor).toBeNull();
    expect(archive.archive.avatars).toHaveBeenCalledTimes(1);
  });

  it('uses the crew bots’ membership for archive-only groups before paging', async () => {
    const archive = deps();
    const chatIds = ['discovered', 'absent', 'left', 'departed', 'outside', 'retired', 'later', 'focused'].map(id => `${id}@g.us`);
    archive.archive.chats.mockResolvedValue(chatIds.map((chatId, index) => ({
      chatId, private: false, title: `Archived ${index}`, retired: chatId === 'retired@g.us',
      lastMessageAt: '2026-12-10T11:00:00.000Z', messageCount: 1
    })));
    const member = { enrollmentStatus: 'DISCOVERED', whatsAppDeparture: null, botIsMember: true };
    const $queryRaw = vi.fn(async () => [
      { ...member, chatId: 'discovered@g.us', runtimeBindingId: 'giz' },
      { ...member, chatId: 'absent@g.us', runtimeBindingId: 'mag', botIsMember: false },
      { ...member, chatId: 'left@g.us', runtimeBindingId: 'mag', enrollmentStatus: 'LEFT' },
      { ...member, chatId: 'departed@g.us', runtimeBindingId: 'mag', whatsAppDeparture: 'REMOVED' },
      { ...member, chatId: 'outside@g.us', runtimeBindingId: 'other-crew' },
      { ...member, chatId: 'later@g.us', runtimeBindingId: 'giz' },
      { ...member, chatId: 'focused@g.us', runtimeBindingId: 'giz', enrollmentStatus: 'ENROLLED', botIsMember: null },
      { ...member, chatId: 'focused@g.us', runtimeBindingId: 'mag' }
    ]);
    const listState = vi.fn(async () => new Map());
    const accountFacts = vi.fn(async () => new Map());
    const inbox = await crewInbox({ ...dbFixtures(), $queryRaw } as never, {
      crewId: 'crew-1', query: 'Archived', when: 'both', sort: 'az', pageSize: 6, chatId: 'focused@g.us'
    }, { ...archive, archive: { ...archive.archive, listState, accountFacts } });

    const chats = inbox.items.flatMap(item => item.type === 'chat' ? [item.chat] : []);
    const missing = { bindingId: 'mag', present: false, acts: false };
    expect(chats[0]).toMatchObject({ id: 'discovered@g.us', defaultSender: 'giz', actionBindingId: 'giz' });
    expect(chats[0]?.bots).toEqual([missing, { bindingId: 'giz', present: true, acts: false }]);
    expect(chats[0]?.departure).toBeUndefined();
    expect(chats.slice(1).map(chat => chat.id)).toEqual(chatIds.slice(1, 6));
    for (const chat of chats.slice(1)) {
      expect(chat.bots).toEqual([missing, { ...missing, bindingId: 'giz' }]);
      expect(chat.defaultSender).toBeUndefined();
    }
    expect(chats[5]).toMatchObject({ former: true, departure: 'unknown' });
    expect(inbox.focus?.chat).toMatchObject({ id: 'focused@g.us', defaultSender: 'mag' });
    expect(inbox.focus?.chat.bots.map(bot => bot.present)).toEqual([true, true]);
    expect($queryRaw).toHaveBeenCalledExactlyOnceWith(expect.anything(), ['mag', 'giz'], chatIds.filter(id => id !== 'retired@g.us'));
    expect(listState).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ chatId: 'later@g.us', bindingId: 'giz' })
    ]), false);
    expect(accountFacts).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ chatId: 'discovered@g.us', bindingId: 'giz' })
    ]), true);
  });

  it('works without plugin relations: dismantled groups fold under "Former groups"', async () => {
    const inbox = await crewInbox(db(), { crewId: 'crew-1', filter: 'community' }, deps(vi.fn(async () => { throw new Error('plugin down'); })));
    const block = inbox.items[0];
    if (block?.type !== 'community') throw new Error('expected a community');
    expect(block.community.former.map(group => group.label)).toEqual(['Former groups']);
    expect(block.community.former[0]!.chats.map(chat => chat.id).sort()).toEqual(['ev@g.us', 'old@g.us', 'photo@g.us']);
  });
});

describe('live list state before paging', () => {
  beforeEach(() => {
    crewChatsMock.mockReset();
    crewChatsMock.mockResolvedValue(base());
  });

  async function twoPages(input: Omit<import('../src/platform/operatorConsole/crewInboxContract').CrewInboxQuery, 'crewId'>,
    archive: import('../src/platform/governance/units/crewInbox').InboxArchive,
    organization?: Parameters<typeof crewInbox>[2]['organization']) {
    const query = { crewId: 'crew-1', pageSize: 2, ...input };
    const dependencies = { archive, ...(organization ? { organization } : {}) };
    const first = await crewInbox(db(), query, dependencies);
    expect(first.nextCursor).toBe(`o${query.pageSize}`);
    const second = await crewInbox(db(), { ...query, cursor: first.nextCursor! }, dependencies);
    return [first, second].map(page => page.items.map(item => item.type === 'chat' ? item.chat.id : item.community.root.id));
  }

  it('keeps the existing pin and name ordering when archived chats come with the first page', async () => {
    const listState = vi.fn(async () => new Map([
      ['999@s.whatsapp.net', { pinned: true }],
      ['351910000002@s.whatsapp.net', { archived: true }]
    ]));
    const accountFacts = vi.fn(async () => new Map());
    const archive = { ...deps().archive, listState, accountFacts };
    // Recent promotes the older pinned person over the newer unpinned person. A–Z keeps name order.
    expect(await twoPages({ filter: 'people' }, archive)).toEqual([
      ['999@s.whatsapp.net', '351910000001@s.whatsapp.net', '351910000002@s.whatsapp.net'], ['351910000003@s.whatsapp.net']
    ]);
    expect(await twoPages({ filter: 'people', sort: 'az' }, archive)).toEqual([
      ['351910000001@s.whatsapp.net', '999@s.whatsapp.net', '351910000002@s.whatsapp.net'], ['351910000003@s.whatsapp.net']
    ]);
    expect(listState).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ chatId: 'sat@g.us' })]), false);
    expect(accountFacts).toHaveBeenCalledWith([expect.anything(), expect.anything(), expect.anything()], true);
  });

  it('includes archived community chats on the first page and keeps the remaining community together', async () => {
    const archive = { ...deps().archive, listState: async () => new Map([
      ['root@g.us', { archived: true }], ['sat@g.us', { archived: true }]
    ]) };
    const first = await crewInbox(db(), { crewId: 'crew-1', filter: 'community', pageSize: 1 }, { archive });
    expect(first.items).toMatchObject([
      { type: 'community', community: { root: { openable: false }, children: [{ id: 'ann@g.us' }] } },
      { chat: { id: 'sat@g.us', archived: true } }, { chat: { id: 'root@g.us', archived: true } }
    ]);
    expect(first.total).toBe(3);
    expect(first.nextCursor).toBeNull();
  });

  it('applies the unread filter to archived chats and keeps the total across pages', async () => {
    const listState = vi.fn(async () => new Map([
      ['book@g.us', { unreadCount: 0, archived: true }],
      ['1234@lid', { unreadCount: null }],
      ['999@s.whatsapp.net', { unreadCount: null }],
      ['351910000001@s.whatsapp.net', { unreadCount: 2 }],
      ['351910000002@s.whatsapp.net', { unreadCount: null, markedUnread: true }],
      ['351910000003@s.whatsapp.net', { unreadCount: 0, markedUnread: true, archived: true }],
      ['gone@g.us', { unreadCount: 20, markedUnread: true }]
    ]));
    // Archive state seen later during enrichment must not move a row out of its page.
    const accountFacts = vi.fn(async () => new Map([['351910000001@s.whatsapp.net', { archived: true }]]));
    const archive = { ...deps().archive, listState, accountFacts };
    const query = { crewId: 'crew-1', filter: 'unread', pageSize: 1 } as const;
    const first = await crewInbox(db(), query, { archive });
    expect(first.items).toMatchObject([
      { chat: { id: '351910000001@s.whatsapp.net' } }, { chat: { id: '351910000003@s.whatsapp.net', archived: true } }
    ]);
    expect(first.items[0]?.type === 'chat' && first.items[0].chat.archived).toBeFalsy();
    expect(first.total).toBe(3);
    expect(first.nextCursor).toBe('o1');
    const second = await crewInbox(db(), { ...query, cursor: first.nextCursor! }, { archive });
    expect(second.items).toMatchObject([{ chat: { id: '351910000002@s.whatsapp.net' } }]);
    expect(second.total).toBe(first.total);
    expect(second.nextCursor).toBeNull();
    expect(first.pageRevision).toEqual(expect.any(String));
    expect(second.pageRevision).toBe(first.pageRevision);
    expect(listState).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ chatId: 'book@g.us' })]), true);
    expect(accountFacts).toHaveBeenCalledWith(expect.any(Array), false);
  });

  it('filters persisted favorites and list membership across pages with a fresh console reader', async () => {
    const mag = ['book@g.us', '351910000002@c.us', '351910000003@c.us'];
    const giz = ['book@g.us', '1234@lid', '351910000003@c.us'];
    const list = (runtimeBindingId: string, name: string, chats: string[]) => ({
      runtimeBindingId, collection: 'lists', state: {
        snapshot: { version: '2', startedAt: 5 },
        actions: [{ kind: 'list', id: '17', name, at: 2 },
          ...chats.map(chatId => ({ kind: 'membership', chatId, id: '17', member: true, at: 3 }))]
      }
    });
    const query = vi.fn(async () => [
      list('mag', 'Trips', mag), list('giz', 'Clubs', giz),
      { runtimeBindingId: 'mag', collection: 'favorites', state: { actions: [{ kind: 'favorites', at: 3, chats: mag }] } },
      { runtimeBindingId: 'giz', collection: 'favorites', state: { actions: [{ kind: 'favorites', at: 3, chats: ['1234@lid'] }] } }
    ]);
    const database = { $queryRaw: query } as never;
    const organization = (ids: string[], listKey?: string) => readInboxOrganization(database, new InboxContactBlocks(), ids, listKey);
    expect(await twoPages({ filter: 'favourites' }, deps().archive, organization)).toEqual([
      ['351910000001@s.whatsapp.net', 'book@g.us'], ['351910000002@s.whatsapp.net', '351910000003@s.whatsapp.net']
    ]);
    expect(await twoPages({ listKey: JSON.stringify(['mag', '17']) }, deps().archive, organization)).toEqual([
      ['book@g.us', '351910000002@s.whatsapp.net'], ['351910000003@s.whatsapp.net']
    ]);
    expect(await twoPages({ listKey: JSON.stringify(['giz', '17']) }, deps().archive, organization)).toEqual([
      ['351910000001@s.whatsapp.net', 'book@g.us'], ['351910000003@s.whatsapp.net']
    ]);
    expect(query).toHaveBeenCalledTimes(6);
  });

  it('uses the selected bot only for the focused chat’s actions', async () => {
    const archive = deps();
    const accountFacts = vi.fn(async (reads: Array<{ chatId: string; bindingId: string }>) =>
      new Map(reads.map(read => [read.chatId, { unreadCount: read.bindingId === 'giz' ? 4 : 1 }])));
    const inbox = await crewInbox(db(), { crewId: 'crew-1', chatId: 'book@g.us', focusBindingId: 'giz' }, {
      ...archive, archive: { ...archive.archive, accountFacts }
    });
    expect(inbox.focus?.chat).toMatchObject({ actionBindingId: 'giz', unreadCount: 4 });
    expect(inbox.items).toContainEqual(expect.objectContaining({ chat: expect.objectContaining({
      id: 'book@g.us', actionBindingId: 'mag', unreadCount: 1
    }) }));
  });

  it('keeps Business labels and their aliased chat memberships separate from personal lists', async () => {
    const actions = [
      { kind: 'list', id: '17', name: 'Trips', at: 2 },
      { kind: 'list', id: '18', name: null, businessLabel: { name: 'Paid', color: 2 }, at: 2 },
      { kind: 'membership', chatId: '1234@lid', id: '18', member: true, at: 3 },
      { kind: 'membership', chatId: '351910000001@c.us', id: '18', member: false, at: 4 }
    ];
    const state = (businessLabels: boolean) => ({ snapshot: { version: '2', startedAt: 5, businessLabels }, actions });
    const database = { $queryRaw: vi.fn(async () => [
      { runtimeBindingId: 'mag', collection: 'lists', state: state(true) },
      { runtimeBindingId: 'giz', collection: 'lists', state: state(false) }
    ]) } as never;
    const organization = await readInboxOrganization(database, new InboxContactBlocks(), ['mag', 'giz']);
    expect(organization.summary.businessLabels).toEqual({ mag: [{ id: '18', name: 'Paid', color: 2 }] });
    expect(organization.summary.lists.map(list => list.name)).toEqual(['Trips', 'Trips']);
    expect(organization.labels('351910000001@s.whatsapp.net', ['1234@lid'])).toEqual({ mag: ['18'] });
    expect(organization.labels('351910000001@s.whatsapp.net', [])).toEqual({});
  });

  it('keeps the normal inbox entry point on local reads, including thumbnails', async () => {
    const conversationAvatarDataUrls = vi.fn(async () => new Map());
    const bridge = vi.fn();
    const provider = vi.fn();
    const database = Object.assign(dbFixtures(), { $queryRaw: vi.fn(async () => []) });
    database.dismantledChat.findMany.mockResolvedValue([]);
    const service: { executeImplementedOperatorConsoleAction(id: string, input: unknown): Promise<unknown> } = Object.assign(
      Object.create(OperatorConsoleOperationsService.prototype), {
        db: database,
        resolveCrewInbox: async () => ({ context: {}, employer: 'mag' }),
        crewArchiveReader: async () => ({
          key: 'crew-1',
          service: { inboxChatHeads: async () => [], inboxMessagePreviews: async () => [], getProfilePicture: provider }
        }),
        crewInboxAvatarArchive: async () => ({ conversationAvatarDataUrls, getProfilePicture: provider }),
        crewInboxCounts: { get: async () => new Map() },
        inboxContactBlocks: new InboxContactBlocks(),
        executeRuntimeBridgeActionForBinding: bridge
      });
    await service.executeImplementedOperatorConsoleAction('crew.inbox', { crewId: 'crew-1', filter: 'favourites' });
    await service.executeImplementedOperatorConsoleAction('crew.inbox', { crewId: 'crew-1', filter: 'people', pageSize: 2 });
    expect(conversationAvatarDataUrls).toHaveBeenCalledExactlyOnceWith(expect.any(Array));
    expect(database.$queryRaw).toHaveBeenCalledTimes(5);
    expect(bridge).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });
});

describe('Unit configuration attention', () => {
  it('links failed translations and exhausted AI limits, ignoring disabled accounts', async () => {
    const service = Object.assign(Object.create(OperatorConsoleOperationsService.prototype), {
      db: { languagePackInstallation: { findMany: async () => [
        { id: 'fr', locale: 'fr', scopeKind: 'PROFILE', subjectId: 'p/2', revisions: [{ state: 'failed' }] },
        { id: 'pt', locale: 'pt-PT', revisions: [], refreshConflictsJson: [] }
      ] } },
      assistantAccounts: { list: async () => ({
        budget: { periodKey: '2026-12', installation: { monthlyTokenLimit: 10, usage: { inputTokens: 7, outputTokens: 3 } } },
        accounts: [{ id: 'disabled', enabled: false, monthlyCallLimit: 0 }]
      }) }
    });
    expect(await service.configurationIncidents()).toMatchObject([
      { title: 'Monthly AI limit reached', actions: [{ path: '/ai?tab=usage' }] },
      { title: 'Translation failed', actions: [{ path: '/units/manage?scopeTab=language&profileId=p%2F2' }] }
    ]);
  });
});
