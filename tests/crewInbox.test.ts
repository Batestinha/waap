import { InboxOrganizationCache } from '../src/platform/operatorConsole/inboxOrganization';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsoleChat, CrewChats } from '../src/platform/governance/units/crewConsole';

const crewChatsMock = vi.fn();
vi.mock('../src/platform/governance/units/crewConsole', () => ({ crewChats: (...args: unknown[]) => crewChatsMock(...args) }));
const { crewInbox } = await import('../src/platform/governance/units/crewInbox');

const cell = (present: boolean, acts = present, departure: 'left' | 'removed' | 'dismantled' | null = null) =>
  ({ present, standsAside: false, acts, profile: present ? { id: 'walk', name: 'Walking club', follows: false } : null, departure });
const chat = (chatId: string, displayName: string, extra: Partial<ConsoleChat> = {}): ConsoleChat => ({
  chatId, displayName, origin: 'GOVERNOR_DERIVED', members: 10, cells: { mag: cell(true), giz: cell(true, false) },
  former: false, dismantled: null, fixture: { fixture: false, reason: null, source: null }, ...extra
});
const person = (chatId: string, name: string, aliases: string[] = [], contexts = 1) => ({ identityId: `id-${name}`, savedBy: [], privateInboundTo: [],
  chatId, aliases, name, units: [], asked: false,
  cells: { mag: { standsAside: false, contexts: Array.from({ length: contexts }, () => ({ source: 'PRIVATE', label: 'x', botProfileId: 'p', unitId: 'u' })) },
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

  it('moves an older pinned chat to the first recent page and an active archived chat to the last page', async () => {
    const listState = vi.fn(async () => new Map([
      ['gone@g.us', { pinned: true }],
      ['book@g.us', { archived: true, pinned: true }]
    ]));
    const accountFacts = vi.fn(async () => new Map());
    const archive = { ...deps().archive, listState, accountFacts };
    expect(await twoPages({ filter: 'standalone', pageSize: 1 }, archive)).toEqual([
      ['gone@g.us'], ['book@g.us']
    ]);
    expect(await twoPages({ filter: 'standalone', pageSize: 1, sort: 'az' }, archive)).toEqual([
      ['gone@g.us'], ['book@g.us']
    ]);
    // Recent promotes the older pinned person over the newer unpinned person. A–Z keeps name order.
    listState.mockResolvedValue(new Map([['999@s.whatsapp.net', { pinned: true }], ['351910000002@s.whatsapp.net', { archived: true }]]));
    expect((await twoPages({ filter: 'people' }, archive))[0]).toEqual(['999@s.whatsapp.net', '351910000001@s.whatsapp.net']);
    expect((await twoPages({ filter: 'people', sort: 'az' }, archive))[0]).toEqual(['351910000001@s.whatsapp.net', '999@s.whatsapp.net']);
    expect(listState).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ chatId: 'sat@g.us' })]), false);
    expect(accountFacts).toHaveBeenCalledWith([expect.anything(), expect.anything()], true);
  });

  it('sends archived community children to the archived page and keeps the remaining community together', async () => {
    const archive = { ...deps().archive, listState: async () => new Map([
      ['root@g.us', { archived: true }], ['sat@g.us', { archived: true }]
    ]) };
    const first = await crewInbox(db(), { crewId: 'crew-1', filter: 'community', pageSize: 1 }, { archive });
    expect(first.items).toMatchObject([{ type: 'community', community: { root: { openable: false }, children: [{ id: 'ann@g.us' }] } }]);
    const second = await crewInbox(db(), { crewId: 'crew-1', filter: 'community', cursor: first.nextCursor!, pageSize: 2 }, { archive });
    expect(second.items).toMatchObject([{ chat: { id: 'sat@g.us', archived: true } }, { chat: { id: 'root@g.us', archived: true } }]);
  });

  it('includes known positive and manually marked chats across pages and excludes zero, unknown and former chats', async () => {
    const listState = vi.fn(async () => new Map([
      ['book@g.us', { unreadCount: 0 }],
      ['1234@lid', { unreadCount: null }],
      ['999@s.whatsapp.net', { unreadCount: null }],
      ['351910000001@s.whatsapp.net', { unreadCount: 2 }],
      ['351910000002@s.whatsapp.net', { unreadCount: null, markedUnread: true }],
      ['351910000003@s.whatsapp.net', { unreadCount: 0, markedUnread: true }],
      ['gone@g.us', { unreadCount: 20, markedUnread: true }]
    ]));
    const accountFacts = vi.fn(async () => new Map());
    const archive = { ...deps().archive, listState, accountFacts };
    expect(await twoPages({ filter: 'unread' }, archive)).toEqual([
      ['351910000001@s.whatsapp.net', '351910000002@s.whatsapp.net'], ['351910000003@s.whatsapp.net']
    ]);
    expect(listState).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ chatId: 'book@g.us' })]), true);
    expect(accountFacts).toHaveBeenCalledWith(expect.any(Array), false);
  });

  it('filters favourites and named list membership by default sender and aliases across pages', async () => {
    const cache = new InboxOrganizationCache();
    cache.observe('mag', {
      version: '1', favorites: ['book@g.us', '351910000002@c.us', '351910000003@c.us'],
      lists: [{ id: '17', name: 'Trips', chats: ['book@g.us', '351910000002@c.us', '351910000003@c.us'] }]
    }, 1);
    cache.observe('giz', {
      version: '1', favorites: ['1234@lid'], lists: [{ id: '17', name: 'Clubs', chats: ['book@g.us', '1234@lid', '351910000003@c.us'] }]
    }, 1);
    const organization = (ids: string[], listKey?: string) => cache.forInbox(ids, listKey);
    expect(await twoPages({ filter: 'favourites' }, deps().archive, organization)).toEqual([
      ['351910000001@s.whatsapp.net', 'book@g.us'], ['351910000002@s.whatsapp.net', '351910000003@s.whatsapp.net']
    ]);
    expect(await twoPages({ listKey: JSON.stringify(['mag', '17']) }, deps().archive, organization)).toEqual([
      ['book@g.us', '351910000002@s.whatsapp.net'], ['351910000003@s.whatsapp.net']
    ]);
    expect(await twoPages({ listKey: JSON.stringify(['giz', '17']) }, deps().archive, organization)).toEqual([
      ['351910000001@s.whatsapp.net', 'book@g.us'], ['351910000003@s.whatsapp.net']
    ]);
  });

  it('keeps verified snapshots account-scoped and discards stale results after a failed mutation', () => {
    const cache = new InboxOrganizationCache();
    cache.observe('mag', { version: '2', lists: [{ id: '17', name: 'Trips', chats: ['1234@lid'] }] }, 2);
    cache.observe('mag', { version: '4', favorites: ['1234@lid'] }, 1);
    cache.observeContact('mag', '1234@lid', true, 3);
    const read = { chatId: '351910000001@c.us', aliases: ['1234@lid'], bindingId: 'mag' };
    const listKey = JSON.stringify(['mag', '17']);
    expect(cache.forInbox(['mag', 'giz'], listKey).match(read)).toEqual({ blocked: true, favourite: true, listKeys: [listKey] });
    expect(cache.forInbox(['mag', 'giz']).match({ ...read, bindingId: 'giz' })).toEqual({});
    cache.forget('mag', 'favourites', 4);
    cache.observe('mag', { version: '3', favorites: [] }, 3);
    expect(cache.forInbox(['mag'], listKey).match(read)).toEqual({ blocked: true, listKeys: [listKey] });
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
        inboxOrganization: new InboxOrganizationCache(),
        executeRuntimeBridgeActionForBinding: bridge
      });
    await service.executeImplementedOperatorConsoleAction('crew.inbox', { crewId: 'crew-1', filter: 'favourites' });
    await service.executeImplementedOperatorConsoleAction('crew.inbox', { crewId: 'crew-1', filter: 'people', pageSize: 2 });
    expect(conversationAvatarDataUrls).toHaveBeenCalledExactlyOnceWith(expect.any(Array));
    expect(database.$queryRaw).toHaveBeenCalledTimes(3);
    expect(bridge).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });
});
