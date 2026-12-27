import { describe, expect, it, vi } from 'vitest';
import { contextsFromRows, crewChats, maskedWid, unitDetail } from '../src/platform/governance/units/crewConsole';
import { PrivateContextResolver } from '../src/platform/governance/units/privateContextResolver';

const crews = { version: 1, crews: [{ id: 'crew-1', employerBindingId: 'mag', createdAt: '', createdBy: 'op', distribution: 'crewOrder',
  chatDistribution: { 'g5@g.us': 'synergetic' },
  workers: [{ bindingId: 'giz', duties: ['standby'], addedAt: '', addedBy: 'op' }] }] };
const link = (botProfileId: string, name: string, directlyAttached: boolean) => ({ botProfileId, origin: directlyAttached ? 'ROOT' : 'GOVERNOR_DERIVED', botProfile: { name } });
const group = (runtimeBindingId: string, chatId: string, displayName: string, links: ReturnType<typeof link>[], standsAside = false,
  enrollmentStatus = 'ENROLLED', whatsAppDeparture: string | null = null) =>
  ({ runtimeBindingId, chatId, displayName, enrollmentStatus, standsAside, whatsAppDeparture, coverage: links });
const groups = [
  group('mag', 'root@g.us', 'Walking club', [link('walk', 'Walking club', true)]),
  group('mag', 'g2@g.us', 'Group 2', [link('walk', 'Walking club', false)]),
  group('mag', 'g5@g.us', 'Group 5', [link('g5', 'Group 5', true)]),
  group('giz', 'root@g.us', 'Walking club', [link('walk', 'Walking club', true)]),
  group('giz', 'g2@g.us', 'Group 2', [link('walk', 'Walking club', false)], true),
  group('giz', 'g5@g.us', 'Group 5', [link('quiet', 'Group 5 · quiet', true)]),
  group('mag', 'book@g.us', 'Book club', [link('book', 'Book club', true)]),
  // 12-10: chats the crew was in: an event group MAG dismantled (GIZ has no recorded departure reason), a trip group MAG was removed from.
  group('mag', 'ev@g.us', 'Event 1', [link('walk', 'Walking club', false)], false, 'LEFT', 'LEFT'),
  group('giz', 'ev@g.us', 'Event 1', [], false, 'LEFT'),
  group('mag', 'trip@g.us', 'Old trip', [link('walk', 'Walking club', false)], false, 'LEFT', 'REMOVED'),
  // A test group marked on 12-10, and a WhatsApp Web canary group.
  group('mag', 'test@g.us', 'Teste A', [link('book', 'Book club', true)]),
  group('giz', 'canary@g.us', 'Canary', [])
];
const walking = { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', rootChatId: 'root@g.us' };
const unitChats = [
  { chatId: 'root@g.us', origin: 'ROOT', unit: walking },
  { chatId: 'g2@g.us', origin: 'GOVERNOR_DERIVED', unit: walking },
  { chatId: 'g5@g.us', origin: 'GOVERNOR_DERIVED', unit: walking },
  { chatId: 'book@g.us', origin: 'DIRECT', unit: { id: 'u-book', kind: 'GROUP', name: 'Book club', rootChatId: 'book@g.us' } },
  { chatId: 'ev@g.us', origin: 'GOVERNOR_DERIVED', unit: walking },
  { chatId: 'trip@g.us', origin: 'GOVERNOR_DERIVED', unit: walking }
];
const fixtureMarks = [{ key: 'chat.fixture/test@g.us', valueJson: { fixture: true, source: 'grandfathered', markedAt: '2026-12-10T13:00:00.000Z' } }];
const member = (identityId: string, runtimeBindingId: string, chatId: string, displayName: string) =>
  ({ identityId, runtimeBindingId, sourceKind: 'MANAGED_GROUP_MEMBER', group: { chatId, displayName, runtimeBindingId } });
const members = [
  member('ana', 'mag', 'g2@g.us', 'Group 2'), member('ana', 'mag', 'book@g.us', 'Book club'), member('ana', 'giz', 'g5@g.us', 'Group 5'),
  member('rui', 'mag', 'book@g.us', 'Book club')
];

function fakeDb() {
  return {
    crewRoster: { findUnique: async () => ({ valueJson: crews }) },
    botSetting: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => where.key === 'runtime.crews.v1' ? { valueJson: crews }
        : where.key === 'whatsappWeb.compatibility.targets.v1' ? { valueJson: [{ sessionId: 's', groupChatId: 'canary@g.us' }, { sessionId: 's', designated: true }] }
          : { valueJson: { enabled: true } }),
      findMany: vi.fn(async ({ where }: { where: { key: { in?: string[] } } }) => fixtureMarks.filter((row) => !where.key.in || where.key.in.includes(row.key)))
    },
    auditLog: { findMany: vi.fn(async () => [
      { action: 'group.dismantled', createdAt: new Date('2026-12-01T10:00:00.000Z'), groupId: 'mag-ev', targetJson: { chatId: 'ev@g.us', runtimeBindingId: 'mag' } }]) },
    dismantledChat: { findMany: vi.fn(async () => [{ chatId: 'ev@g.us', runtimeBindingId: 'mag', dismantledAt: new Date('2026-12-01T10:00:00.000Z'), via: 'group' }]) },
    groupCommunityMetadata: { findMany: vi.fn(async () => []) },
    runtimeBinding: { findMany: vi.fn(async () => [{ id: 'mag', displayName: null, account: { displayName: 'MAG' } }, { id: 'giz', displayName: 'GIZ', account: null }]) },
    groupRegistry: { findMany: vi.fn(async ({ where }: { where: { chatId?: { in: string[] } } }) =>
      where.chatId ? groups.filter((row) => where.chatId!.in.includes(row.chatId)) : groups) },
    unitChat: { findMany: vi.fn(async () => unitChats) },
    unit: { findUnique: vi.fn(async () => ({ ...walking, chats: unitChats.filter((row) => row.unit.id === 'u-walk').map(({ chatId, origin }) => ({ chatId, origin })) })) },
    identityAccessRecord: { findMany: vi.fn(async () => members) },
    personalAccess: { findMany: vi.fn(async () => [
      { runtimeBindingId: 'mag', identityId: 'ana', botProfileId: 'help', botProfile: { ownership: { unitId: 'help-unit', unit: { name: 'Helpdesk' } } } },
      { runtimeBindingId: 'giz', identityId: 'rui', botProfileId: null }
    ]) },
    privateContextChoice: { findMany: vi.fn(async () => [{ identityId: 'ana' }]) },
    botProfile: { findMany: vi.fn(async () => [
      { id: 'walk', name: 'Walking club' }, { id: 'g5', name: 'Group 5' }, { id: 'quiet', name: 'Group 5 · quiet' },
      { id: 'book', name: 'Book club' }, { id: 'help', name: 'Helpdesk' }]) },
    waIdentity: { findMany: vi.fn(async () => [
      { id: 'ana', wid: '351900000873@s.whatsapp.net', displayName: 'Ana Ribeiro' },
      { id: 'rui', wid: '351900000412@s.whatsapp.net', displayName: null }]) },
    pluginInstance: { findMany: vi.fn(async () => [
      { pluginId: 'official.event-manager', botProfile: { name: 'Walking club' } },
      { pluginId: 'official.event-manager', botProfile: { name: 'Group 5' } },
      { pluginId: 'official.onboarding', botProfile: { name: 'Walking club' } }]) },
  };
}

describe('crew chats', () => {
  it('groups chats by community, then standalone groups, with every crew bot\'s profile per chat', async () => {
    const result = await crewChats(fakeDb() as never, { crewId: 'crew-1' });
    expect(result.bots.map((bot) => [bot.name, bot.standing])).toEqual([['MAG', 'employer'], ['GIZ', 'worker']]);
    expect(result.communities.map((unit) => [unit.name, unit.members, unit.chats.map((chat) => chat.displayName), unit.profilesPerBot]))
      .toEqual([['Walking club', 1, ['Walking club', 'Group 2', 'Group 5', 'Old trip'], { mag: 2, giz: 2 }]]);
    const g5 = result.communities[0]!.chats.find(chat => chat.displayName === 'Group 5')!;
    // The crew document still carries legacy distribution settings: they are ignored, not shown.
    expect(g5).not.toHaveProperty('distribution');
    expect(result).not.toHaveProperty('distribution');
    expect(g5.cells.giz).toEqual({ present: true, standsAside: false, profile: { id: 'quiet', name: 'Group 5 · quiet', follows: false }, acts: true, departure: null });
    expect(g5.former).toBe(false);
    expect(result.communities[0]!.chats.find(chat => chat.displayName === 'Group 2')!.cells.giz).toMatchObject({ standsAside: true, acts: false, profile: { follows: true } });
    expect(result.groups.map((chat) => [chat.displayName, chat.cells.mag?.profile?.name, chat.cells.giz?.present]))
      .toEqual([['Book club', 'Book club', false], ['Canary', undefined, true], ['Event 1', 'Walking club', false], ['Teste A', 'Book club', false]]);
  });

  it('lists the chats the crew left, telling a dismantle and a removal apart from leaving (12-10)', async () => {
    const result = await crewChats(fakeDb() as never, { crewId: 'crew-1' });
    const chats = new Map(result.communities[0]!.chats.map((chat) => [chat.displayName, chat]));
    expect(chats.has('Event 1')).toBe(false);
    const event = result.groups.find(row => row.chatId === 'ev@g.us')!;
    expect(event.former).toBe(true);
    expect(event.dismantled).toEqual({ at: '2026-12-01T10:00:00.000Z', bindingId: 'mag', via: 'group' });
    expect([event.cells.mag!.departure, event.cells.giz!.departure]).toEqual(['dismantled', 'unknown']);
    expect(event.cells.mag).toMatchObject({ present: false, acts: false });
    const trip = chats.get('Old trip')!;
    expect([trip.former, trip.dismantled, trip.cells.mag!.departure, trip.cells.giz!.departure]).toEqual([true, null, 'removed', null]);
    // A former chat gives nobody a private context.
    const ana = result.people.rows.find((person) => person.identityId === 'ana')!;
    expect(ana.cells.mag!.contexts.some((context) => context.label.includes('Event'))).toBe(false);
  });

  it('tells test groups from production: own mark, its community, the canary (12-10)', async () => {
    const result = await crewChats(fakeDb() as never, { crewId: 'crew-1' });
    const groups = new Map(result.groups.map((chat) => [chat.displayName, chat.fixture]));
    expect(groups.get('Teste A')).toEqual({ fixture: true, reason: 'marked', source: 'grandfathered' });
    expect(groups.get('Canary')).toEqual({ fixture: true, reason: 'canary', source: null });
    expect(groups.get('Book club')).toEqual({ fixture: false, reason: null, source: null });
    expect(result.communities[0]!.fixture).toBe(false);
    fixtureMarks.push({ key: 'chat.fixture/root@g.us', valueJson: { fixture: true, source: 'operator', markedAt: '2026-12-10T13:00:00.000Z' } });
    try {
      const marked = await crewChats(fakeDb() as never, { crewId: 'crew-1' });
      expect(marked.communities[0]!.fixture).toBe(true);
      expect(marked.communities[0]!.chats.map((chat) => chat.fixture.reason)).toEqual(['marked', 'community', 'community', 'community']);
    } finally { fixtureMarks.pop(); }
  });

  it('lists people with each bot\'s profiles, as the bots count them', async () => {
    const result = await crewChats(fakeDb() as never, { crewId: 'crew-1' });
    expect(result.people.total).toBe(2);
    // By name: a person without one sorts by their masked number.
    expect(result.people.rows.map((person) => person.identityId)).toEqual(['rui', 'ana']);
    const [rui, ana] = result.people.rows;
    expect(ana!.name).toBe('Ana Ribeiro');
    expect(ana!.asked).toBe(true);
    expect(ana!.units).toEqual(['Book club', 'Walking club']);
    expect(ana!.cells.mag!.contexts.map((context) => [context.source, context.label])).toEqual([
      ['COMMUNITY', 'Walking club · Group 5'], ['COMMUNITY', 'Walking club · Walking club'], ['GROUP', 'Book club'], ['PRIVATE', 'Helpdesk']
    ]);
    expect(ana!.cells.giz!.contexts.map((context) => context.label)).toEqual(['Walking club · Group 5 · quiet', 'Walking club · Walking club']);
    expect(rui!.name).toBe('+351 ••••••' + ' 412');
    expect(rui!.cells.giz).toEqual({ standsAside: true, contexts: [] });
    const filtered = await crewChats(fakeDb() as never, { crewId: 'crew-1', query: 'ana' });
    expect(filtered.people.rows.map((person) => person.identityId)).toEqual(['ana']);
  });

  it('treats a bot outside every crew as a crew of one', async () => {
    const db = fakeDb();
    db.runtimeBinding.findMany = vi.fn(async () => [{ id: 'solo', displayName: 'TEST BOT 1', account: null }]);
    db.groupRegistry.findMany = vi.fn(async () => []);
    const result = await crewChats(db as never, { crewId: 'solo' });
    expect(result.bots).toEqual([{ bindingId: 'solo', standing: 'solo', name: 'TEST BOT 1' }]);
    db.runtimeBinding.findMany = vi.fn(async () => []);
    await expect(crewChats(db as never, { crewId: 'nope' })).rejects.toThrow('Unknown crew.');
  });
});

describe('community page', () => {
  it('shows why each chat belongs, the layout per bot, plugins and members without website roles', async () => {
    const result = await unitDetail(fakeDb() as never, { crewId: 'crew-1', unitId: 'u-walk' });
    expect(result.chats.map((chat) => [chat.displayName, chat.origin, chat.former])).toEqual([
      ['Walking club', 'ROOT', false], ['Event 1', 'GOVERNOR_DERIVED', true], ['Group 2', 'GOVERNOR_DERIVED', false],
      ['Group 5', 'GOVERNOR_DERIVED', false], ['Old trip', 'GOVERNOR_DERIVED', true]]);
    expect(result.unit.fixture).toBe(false);
    expect(result.layout.mag).toEqual([
      { botProfileId: 'walk', name: 'Walking club', chats: ['Walking club', 'Group 2'] }, { botProfileId: 'g5', name: 'Group 5', chats: ['Group 5'] }]);
    expect(result.layout.giz!.map((entry) => [entry.name, entry.chats])).toEqual([['Group 5 · quiet', ['Group 5']], ['Walking club', ['Walking club']]]);
    expect(result.plugins).toEqual([
      { pluginId: 'official.event-manager', profiles: ['Group 5', 'Walking club'] }, { pluginId: 'official.onboarding', profiles: ['Walking club'] }]);
    expect(result).not.toHaveProperty('roles');
  });
});

describe('private contexts for the console', () => {
  it('match the bots\' own resolver', async () => {
    const acting = [
      { chatId: 'root@g.us', botProfileId: 'walk', unitId: 'u-walk', unitName: 'Walking club', isUnitRoot: true },
      { chatId: 'g5@g.us', botProfileId: 'g5', unitId: 'u-walk', unitName: 'Walking club', isUnitRoot: false },
      { chatId: 'book@g.us', botProfileId: 'book', unitId: 'u-book', unitName: 'Book club', isUnitRoot: true }
    ];
    const units = [{ id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club' }, { id: 'u-book', kind: 'GROUP', name: 'Book club' }];
    const profiles = [{ id: 'walk', name: 'Walking club' }, { id: 'g5', name: 'Group 5' }, { id: 'book', name: 'Book club' }, { id: 'help', name: 'Helpdesk' }];
    const privateRows = [{ unitId: 'help-unit', botProfileId: 'help', botProfile: { ownership: { unitId: 'help-unit', unit: { name: 'Helpdesk' } } } }];
    const memberships = [{ group: { chatId: 'g5@g.us', displayName: 'Group 5' } }, { group: { chatId: 'book@g.us', displayName: 'Book club' } }];
    const db = {
      personalAccess: { findMany: vi.fn(async () => privateRows) },
      identityAccessRecord: { findMany: vi.fn(async () => memberships) },
      unit: { findMany: vi.fn(async () => units) },
      botProfile: { findMany: vi.fn(async () => profiles) }
    };
    const resolver = new PrivateContextResolver(db as never, 'mag', { profilesMode: async () => ({ v2: true }), actingChats: async () => acting } as never);
    const fromBots = await resolver.contextsFor('ana');
    const fromConsole = contextsFromRows({
      identityId: 'ana', privateRows, acting,
      memberChats: new Map(memberships.map((row) => [row.group.chatId, row.group.displayName])),
      units: new Map(units.map((unit) => [unit.id, unit])), profileNames: new Map(profiles.map((profile) => [profile.id, profile.name]))
    });
    expect(fromConsole).toEqual(fromBots.map(({ key: _key, ...context }) => context));
    expect(contextsFromRows({ identityId: 'ana', privateRows: [{ botProfileId: null }], acting, memberChats: new Map(), units: new Map(), profileNames: new Map() })).toBeNull();
  });

  it('hides the middle of a phone number and names other ids plainly', () => {
    expect(maskedWid('351912345412@s.whatsapp.net')).toBe('+351 •••••• 412');
    expect(maskedWid('123456789@lid')).toBe('WhatsApp contact');
  });
});
