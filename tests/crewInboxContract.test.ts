import { describe, expect, it } from 'vitest';
import { filterInbox, pageInbox, separateArchivedInboxChats, sortInbox, type InboxChat, type InboxItem } from '../src/platform/operatorConsole/crewInboxContract';

const chat = (id: string, extra: Partial<InboxChat> = {}): InboxChat => ({ id, kind: 'personal', title: id, lastMessageAt: null, messageCount: 0,
  bots: [], fixture: false, former: false, dismantled: false, ignored: false, ...extra });
const one = (value: InboxChat): InboxItem => ({ type: 'chat', chat: value });
const community: InboxItem = { type: 'community', community: {
  root: chat('root@g.us', { kind: 'community', title: 'Walking club', members: 80, role: 'root' }),
  children: [
    chat('b@g.us', { kind: 'group', title: 'Bravo', lastMessageAt: '2026-12-10T10:00:00Z', messageCount: 5 }),
    chat('a@g.us', { kind: 'group', title: 'Alpha', lastMessageAt: '2026-12-01T10:00:00Z', messageCount: 50 }),
    chat('n@g.us', { kind: 'group', title: 'News', role: 'announcement' })
  ],
  former: [{ label: 'Retired', pluginId: 'governor', chats: [chat('old@g.us', { kind: 'group', title: 'Old', former: true, dismantled: true })] }]
} };
const items: InboxItem[] = [
  one(chat('ana', { title: 'Ana', lastMessageAt: '2026-12-11T09:00:00Z', messageCount: 3 })),
  one(chat('zé', { title: 'Zé' })),
  one(chat('bia', { title: 'Bia' })),
  one(chat('g@g.us', { kind: 'group', title: 'Climbers', members: 12, lastMessageAt: '2026-11-01T00:00:00Z', messageCount: 900 })),
  community
];
const ids = (rows: InboxItem[]) => rows.map(row => row.type === 'chat' ? row.chat.id : row.community.root.id);

describe('crew inbox ordering', () => {
  it('puts the newest activity first and people without records last, by name', () => {
    expect(ids(sortInbox(items, 'recent'))).toEqual(['ana', 'root@g.us', 'g@g.us', 'bia', 'zé']);
  });
  it('sorts by name both ways, communities by their main group', () => {
    expect(ids(sortInbox(items, 'az'))).toEqual(['ana', 'bia', 'g@g.us', 'root@g.us', 'zé']);
    expect(ids(sortInbox(items, 'za'))).toEqual(['zé', 'root@g.us', 'g@g.us', 'bia', 'ana']);
  });
  it('sorts by messages, members and oldest activity', () => {
    expect(ids(sortInbox(items, 'messages')).slice(0, 3)).toEqual(['g@g.us', 'root@g.us', 'ana']);
    expect(ids(sortInbox(items, 'size')).slice(0, 2)).toEqual(['root@g.us', 'g@g.us']);
    expect(ids(sortInbox(items, 'oldest')).slice(0, 3)).toEqual(['g@g.us', 'root@g.us', 'ana']);
  });
  it('sorts a community\'s groups by the same key', () => {
    const block = sortInbox([community], 'recent')[0]!;
    expect(block.type === 'community' && block.community.children.map(row => row.title)).toEqual(['Bravo', 'Alpha', 'News']);
    const byName = sortInbox([community], 'za')[0]!;
    expect(byName.type === 'community' && byName.community.children.map(row => row.title)).toEqual(['News', 'Bravo', 'Alpha']);
  });
});

describe('crew inbox filters and pages', () => {
  it('keeps a community whose groups match and shows only those', () => {
    const rows = filterInbox(items, { crewId: 'c', query: 'alp' });
    expect(ids(rows)).toEqual(['root@g.us']);
    expect(rows[0]!.type === 'community' && rows[0]!.community.children.map(row => row.id)).toEqual(['a@g.us']);
  });
  it('filters by kind, current/former and state', () => {
    expect(ids(filterInbox(items, { crewId: 'c', filter: 'people' }))).toEqual(['ana', 'zé', 'bia']);
    expect(ids(filterInbox(items, { crewId: 'c', filter: 'standalone' }))).toEqual(['g@g.us']);
    const current = filterInbox([community], { crewId: 'c', when: 'current' })[0]!;
    expect(current.type === 'community' && current.community.former).toEqual([]);
    const dismantled = filterInbox(items, { crewId: 'c', state: 'dismantled' });
    expect(ids(dismantled)).toEqual(['root@g.us']);
  });
  it('hides ignored chats unless asked for', () => {
    const hidden = [one(chat('x', { ignored: true }))];
    expect(filterInbox(hidden, { crewId: 'c' })).toEqual([]);
    expect(ids(filterInbox(hidden, { crewId: 'c', state: 'ignored' }))).toEqual(['x']);
  });
  it('preserves ignored community children without a chat filter', () => {
    const ignored = chat('ignored@g.us', { ignored: true, unreadCount: 2, favourite: true, listKeys: ['trips'] });
    const matching = chat('match@g.us', { unreadCount: 2, favourite: true, listKeys: ['trips'] });
    const block: InboxItem = { type: 'community', community: { ...community.community, children: [ignored, matching] } };
    expect(filterInbox([block], { crewId: 'c' })[0]).toBeDefined();
    for (const filters of [{}, { filter: 'community' }] as const) {
      const query = { crewId: 'c', ...filters };
      expect(separateArchivedInboxChats(filterInbox([block], query), query)).toEqual([block]);
    }
    for (const filters of [{ filter: 'unread' }, { filter: 'favourites' }, { listKey: 'trips' }] as const) {
      expect(filterInbox([block], { crewId: 'c', ...filters })).toMatchObject([
        { community: { children: [{ id: matching.id }] } }
      ]);
    }
  });
  it('pages with an opaque offset cursor', () => {
    const first = pageInbox(items, { pageSize: 2 });
    expect(first.items).toHaveLength(2);
    const second = pageInbox(items, { pageSize: 2, cursor: first.nextCursor! });
    expect(ids(second.items)).toEqual(ids(items.slice(2, 4)));
    expect(pageInbox(items, { pageSize: 2, cursor: 'o4' }).nextCursor).toBeNull();
    expect(pageInbox(items, { pageSize: 2, cursor: 'garbage' }).items).toEqual(items.slice(0, 2));
  });

  it('adds every archived row to the first page without using an active slot', () => {
    const archived = ['Alba', 'Bruno', 'Cris'].map(id => one(chat(id, { archived: true })));
    const sorted = sortInbox([...items, ...archived], 'za');
    const first = pageInbox(sorted, { pageSize: 2 });
    expect(ids(first.items)).toEqual(['zé', 'root@g.us', 'Cris', 'Bruno', 'Alba']);
    expect(first.nextCursor).toBe('o2');
    const second = pageInbox(sorted, { pageSize: 2, cursor: first.nextCursor! });
    expect(ids(second.items)).toEqual(['g@g.us', 'bia']);
    expect(second.nextCursor).toBe('o4');
    expect(pageInbox(sorted, { pageSize: 2, cursor: second.nextCursor! })).toEqual({ items: [items[0]], nextCursor: null });
  });

  it('returns all archived rows with no continuation when there are no active rows', () => {
    const archived = ['Alba', 'Bruno', 'Cris'].map(id => one(chat(id, { archived: true })));
    expect(pageInbox(archived, { pageSize: 1 })).toEqual({ items: archived, nextCursor: null });
  });
});

it('keeps only exclusive groups and fixed private threads in an individual inbox',()=>{
  const a={bindingId:'a',present:true,acts:true};
  const b={bindingId:'b',present:true,acts:false};
  const result=filterInbox([one(chat('dm',{threadBindingId:'a'})),one(chat('dm',{threadBindingId:'b'})),
    one(chat('shared',{kind:'group',bots:[a,b]})),
    {type:'community',community:{root:chat('root',{kind:'community',bots:[a,b]}),
      children:[chat('child',{kind:'group',bots:[a]}),chat('shared2',{kind:'group',bots:[a,b]})],former:[]}}
  ],{crewId:'c',exclusiveBindingId:'a'});
  expect(result).toHaveLength(2);
  expect(result[0]).toMatchObject({chat:{threadBindingId:'a'}});
  expect(result[1]?.type==='community' && result[1].community.children.map(c=>c.id)).toEqual(['child']);
});
