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

function db() {
  return {
    waChat: { findMany: vi.fn(async () => [{ runtimeBindingId: 'giz', chatId: '1234@lid' }, { runtimeBindingId: 'mag', chatId: '351910000002@s.whatsapp.net' }]) },
    groupCommunityMetadata: { findMany: vi.fn(async () => [{ group: { chatId: 'ann@g.us' } }]) },
    dismantledChat: { findMany: vi.fn(async () => [
      { chatId: 'ev@g.us', formerParentChatId: 'root@g.us', formerUnitId: 'u-walk', formerRelationOwner: 'gov', dismantledAt: new Date('2026-12-01T10:00:00.000Z') },
      { chatId: 'photo@g.us', formerParentChatId: null, formerUnitId: 'u-walk', formerRelationOwner: null, dismantledAt: new Date('2026-12-02T10:00:00.000Z') }]) },
    groupRegistry: { findMany: vi.fn(async () => [{ chatId: 'ign@g.us', displayName: 'Spam group', runtimeBindingId: 'mag' }]) }
  } as never;
}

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
