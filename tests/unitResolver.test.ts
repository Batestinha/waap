import { describe, expect, it, vi } from 'vitest';
import { EnrollmentStatus } from '@prisma/client';
import { UnitResolver } from '../src/platform/governance/units/unitResolver';
import { PluginUnitSettings } from '../src/platform/governance/units/pluginUnitSettings';
import { PluginScopeResolver } from '../src/platform/pluginRuntime/runtime/pluginScopeResolver';
import { withUnitClockContext } from '../src/platform/governance/scopes/unitClockContext';

interface Group { runtimeBindingId: string; chatId: string; enrollmentStatus: EnrollmentStatus; standsAside?: boolean; managementMode?: 'MANAGE' | 'OBSERVE';
  coverage: Array<{ id: string; botProfileId: string; directlyAttached: boolean }> }

function fakeDb(input: { v2?: boolean; groups: Group[]; units?: Array<{ id: string; rootChatId: string | null; chats: string[] }> }) {
  const unitChats = (input.units ?? []).flatMap((unit) => unit.chats.map((chatId, index) => ({ unitId: unit.id, chatId, createdAt: new Date(index * 1000) })));
  return {
    botSetting: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => where.key === 'platform.profiles.v2' && input.v2 !== undefined
        ? { valueJson: { enabled: input.v2 } } : null)
    },
    groupRegistry: {
      findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { runtimeBindingId: string; chatId: string } } }) => {
        const key = where.runtimeBindingId_chatId;
        const group = input.groups.find((candidate) => candidate.runtimeBindingId === key.runtimeBindingId && candidate.chatId === key.chatId);
        return group ? { id: `${group.runtimeBindingId}:${group.chatId}`, chatId: group.chatId, displayName: `Group ${group.chatId}`,
          enrollmentStatus: group.enrollmentStatus, managementMode: group.managementMode ?? 'OBSERVE', standsAside: group.standsAside ?? false,
          coverage: [...group.coverage].sort((a, b) => a.id.localeCompare(b.id)) } : null;
      }),
      findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string } }) => input.groups
        .filter((group) => group.runtimeBindingId === where.runtimeBindingId && group.enrollmentStatus === EnrollmentStatus.ENROLLED && !group.standsAside)
        .sort((a, b) => a.chatId.localeCompare(b.chatId))
        .map((group) => ({ chatId: group.chatId, coverage: [...group.coverage].sort((a, b) => a.id.localeCompare(b.id)) }))),
      findFirst: vi.fn(async ({ where }: { where: { id: string; runtimeBindingId: string } }) => {
        const group = input.groups.find((candidate) => `${candidate.runtimeBindingId}:${candidate.chatId}` === where.id && candidate.runtimeBindingId === where.runtimeBindingId);
        return group ? { chatId: group.chatId } : null;
      })
    },
    unitChat: {
      findUnique: vi.fn(async ({ where }: { where: { chatId: string } }) => unitChats.find((row) => row.chatId === where.chatId) ?? null),
      findMany: vi.fn(async ({ where }: { where: { unitId?: string; chatId?: { in: string[] } } }) => unitChats
        .filter((row) => (where.unitId === undefined || row.unitId === where.unitId) && (!where.chatId || where.chatId.in.includes(row.chatId)))
        .map((row) => ({ ...row, unit: { name: `Unit ${row.unitId}`, rootChatId: input.units?.find((unit) => unit.id === row.unitId)?.rootChatId ?? null } })))
    },
    unit: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const unit = input.units?.find((candidate) => candidate.id === where.id);
        return unit ? { id: unit.id, name: `Unit ${unit.id}`, rootChatId: unit.rootChatId, chats: unitChats.filter((row) => row.unitId === unit.id) } : null;
      })
    },
    unitAuthority: { findUnique: async ({ where }: { where: { unitId: string } }) => {
      const chats = unitChats.filter(c => c.unitId === where.unitId);
      const members = input.groups.filter(g => chats.some(c => c.chatId === g.chatId) && !g.standsAside && g.enrollmentStatus === 'ENROLLED');
      if (!members.length) return null;
      return { crewId: 'crew', defaultProfileId: members[0]!.coverage[0]!.botProfileId,
        specialists: members.map(g => ({ botId: g.runtimeBindingId, profileId: g.coverage[0]!.botProfileId })) };
    } },
    bot: { findMany: async () => [...new Set(input.groups.map(g => g.runtimeBindingId))].map(id => ({ id, account: { runtimeBinding: { id } } })) },
    unitCoverage: {
      findFirst: async ({ where }: { where: { group: { runtimeBindingId: string; chatId: string } } }) =>
        unitChats.some(c => c.chatId === where.group.chatId) ? input.groups.find(g => g.runtimeBindingId === where.group.runtimeBindingId &&
          g.chatId === where.group.chatId && !g.standsAside && g.enrollmentStatus === 'ENROLLED')?.coverage[0] : null,
      findMany: async ({ where }: { where: { group: { runtimeBindingId: string } } }) => input.groups
        .filter(g => g.runtimeBindingId === where.group.runtimeBindingId && !g.standsAside && g.enrollmentStatus === 'ENROLLED')
        .flatMap(g => (input.units ?? []).filter(u => u.chats.includes(g.chatId)).map(u => ({
          unitId: u.id, unit: { name: 'Unit ' + u.id }, rootChatId: u.rootChatId, group: g, botProfileId: g.coverage[0]!.botProfileId })))
    }
  };
}

const enrolled = EnrollmentStatus.ENROLLED;
const link = (id: string, botProfileId: string, directlyAttached = true) => ({ id, botProfileId, directlyAttached });

describe('unit resolver', () => {
  it.each([undefined, false, true])('uses unit membership regardless of the previous switch (%s)', async mode => {
    const db = fakeDb({ ...(mode === undefined ? {} : { v2: mode }),
      groups: [{ runtimeBindingId: 'mag', chatId: 'g1@g.us', enrollmentStatus: enrolled, coverage: [link('a','settings')] }],
      units: [{ id: 'community', rootChatId: 'g1@g.us', chats: ['g1@g.us'] }] });
    const resolver = new UnitResolver(db as never, 'mag');
    expect(await resolver.unitForChat('g1@g.us')).toBe('community');
    expect(await resolver.profileForUnit('community', 'g1@g.us')).toBe('settings');
    expect(db.botSetting.findUnique).not.toHaveBeenCalled();
  });

  it('gives each crew bot its own profile in one unit when v2 is on', async () => {
    const db = fakeDb({
      v2: true,
      groups: [
        { runtimeBindingId: 'mag', chatId: 'root@g.us', enrollmentStatus: enrolled, coverage: [link('a', 'walking')] },
        { runtimeBindingId: 'mag', chatId: 'g5@g.us', enrollmentStatus: enrolled, coverage: [link('b', 'walking')] },
        { runtimeBindingId: 'giz', chatId: 'g5@g.us', enrollmentStatus: enrolled, coverage: [link('c', 'giz-profile')] },
        { runtimeBindingId: 'giz', chatId: 'root@g.us', enrollmentStatus: enrolled, standsAside: true, coverage: [link('d', 'walking')] }
      ],
      units: [{ id: 'unit-walking', rootChatId: 'root@g.us', chats: ['root@g.us', 'g5@g.us'] }]
    });
    const mag = new UnitResolver(db as never, 'mag');
    const giz = new UnitResolver(db as never, 'giz');
    expect(await mag.unitForChat('g5@g.us')).toBe('unit-walking');
    expect(await giz.unitForChat('g5@g.us')).toBe('unit-walking');
    expect(await mag.profileForUnit('unit-walking', 'g5@g.us')).toBe('walking');
    expect(await mag.profileForUnit('unit-walking')).toBe('walking');
    // GIZ stands aside in the root, so the unit's profile for it is the one it uses in group 5.
    expect(await giz.profileForUnit('unit-walking')).toBe('giz-profile');
    expect(await giz.chatsBotActsIn('unit-walking')).toEqual(['g5@g.us']);
    expect(await mag.unitForChat('elsewhere@g.us')).toBeNull();
    expect(await mag.profileForUnit('unknown-unit')).toBeNull();
  });

  it('never routes an enrolled but unassigned group', async () => {
    const db = fakeDb({ groups: [{ runtimeBindingId: 'mag', chatId: 'g1@g.us', enrollmentStatus: enrolled, coverage: [] }] });
    expect(await new UnitResolver(db as never, 'mag').profileForChat('g1@g.us')).toBeNull();
  });

  it('gives no profile in a group the bot left or stands aside in', async () => {
    const db = fakeDb({ groups: [
      { runtimeBindingId: 'mag', chatId: 'left@g.us', enrollmentStatus: EnrollmentStatus.DISCOVERED, coverage: [link('a', 'p')] },
      { runtimeBindingId: 'mag', chatId: 'aside@g.us', enrollmentStatus: enrolled, standsAside: true, coverage: [link('b', 'p')] }
    ] });
    const resolver = new UnitResolver(db as never, 'mag');
    expect(await resolver.profileForChat('left@g.us')).toBeNull();
    expect(await resolver.profileForChat('aside@g.us')).toBeNull();
  });


});

describe('plugin scope settings', () => {
  const settings = () => ({
    isEnabled: vi.fn(async (_pluginId: string, profile: string) => profile !== 'off-profile'),
    resolveConfig: vi.fn(async (_pluginId: string, profile: string) => ({ config: { profile } })),
    configure: vi.fn(async () => {}),
    clockFor: vi.fn(async () => ({}) as never),
    listEnabledProfiles: vi.fn(async () => [
      { profileId: 'walking', kind: 'GROUP_BUNDLE' as never, name: 'Walking club' },
      { profileId: 'walking', kind: 'SINGLE_GROUP' as never, name: 'Group 5' }
    ])
  });

  it('lists the units where this bot uses a profile that enables the plugin', async () => {
    const db = fakeDb({
      v2: true,
      groups: [
        { runtimeBindingId: 'giz', chatId: 'root@g.us', enrollmentStatus: enrolled, coverage: [link('a', 'walking')] },
        { runtimeBindingId: 'giz', chatId: 'g5@g.us', enrollmentStatus: enrolled, coverage: [link('b', 'walking')] },
        { runtimeBindingId: 'giz', chatId: 'solo@g.us', enrollmentStatus: enrolled, coverage: [link('c', 'walking')] },
        { runtimeBindingId: 'giz', chatId: 'off@g.us', enrollmentStatus: enrolled, coverage: [link('d', 'other')] }
      ],
      units: [
        { id: 'unit-walking', rootChatId: 'root@g.us', chats: ['root@g.us', 'g5@g.us'] },
        { id: 'unit-solo', rootChatId: null, chats: ['solo@g.us'] },
        { id: 'unit-off', rootChatId: null, chats: ['off@g.us'] }
      ]
    });
    const scoped = new PluginUnitSettings(new UnitResolver(db as never, 'giz'), settings());
    expect(await scoped.listEnabledUnits('p')).toEqual([
      { unitId: 'unit-walking', profileId: 'walking', kind: 'SINGLE_GROUP', name: 'Unit unit-walking' },
      { unitId: 'unit-solo', profileId: 'walking', kind: 'SINGLE_GROUP', name: 'Unit unit-solo' }
    ]);
  });

  it('answers for the Bot Profile this bot uses in the event\'s chat', async () => {
    const db = fakeDb({
      v2: true,
      groups: [
        { runtimeBindingId: 'giz', chatId: 'root@g.us', enrollmentStatus: enrolled, coverage: [link('a', 'walking')] },
        { runtimeBindingId: 'giz', chatId: 'g5@g.us', enrollmentStatus: enrolled, coverage: [link('b', 'walking')] }
      ],
      units: [{ id: 'unit-walking', rootChatId: 'root@g.us', chats: ['root@g.us', 'g5@g.us'] }]
    });
    const profiles = settings();
    const scoped = new PluginUnitSettings(new UnitResolver(db as never, 'giz'), profiles);
    expect(await scoped.resolveConfig('p', 'unit-walking')).toEqual({ config: { profile: 'walking' } });
    expect(await withUnitClockContext({ unitId: 'unit-walking', groupWid: 'g5@g.us' }, () => scoped.resolveConfig('p', 'unit-walking')))
      .toEqual({ config: { profile: 'walking' } });
    await withUnitClockContext({ unitId: 'unit-walking', groupWid: 'g5@g.us' }, () => scoped.setConfig('p', 'unit-walking', { b: 2 }));
    expect(profiles.configure).toHaveBeenCalledWith('p', 'walking', { profile: 'walking', b: 2 });
  });

  it('treats a unit the bot does not act in as plugin off and unconfigured', async () => {
    const db = fakeDb({ v2: true, groups: [], units: [{ id: 'u', rootChatId: null, chats: ['x@g.us'] }] });
    const scoped = new PluginUnitSettings(new UnitResolver(db as never, 'giz'), settings());
    expect(await scoped.isEnabled('p', 'u')).toBe(false);
    expect(await scoped.resolveConfig('p', 'u')).toEqual({ config: {}, sources: [] });
    await expect(scoped.setConfig('p', 'u', {})).rejects.toThrow('uses no Bot Profile');
  });

  it('requires a serving profile even when an unrelated profile has the same ID', async () => {
    const profiles = settings();
    const scoped = new PluginUnitSettings(new UnitResolver(fakeDb({ groups: [] }) as never, 'mag'), profiles);
    expect(await scoped.isEnabled('p', 'tm')).toBe(false);
    expect(profiles.isEnabled).not.toHaveBeenCalled();
  });
});

describe('PluginUnitSettings keeps the event context for the profile', () => {
  it('re-keys the clock and language contexts from the unit to the profile', async () => {
    const { configuredTextLocale, withConfiguredTextLocale } = await import('../src/platform/i18n/configuredTextContext');
    const { currentUnitClockContext } = await import('../src/platform/governance/scopes/unitClockContext');
    const seen: unknown[] = [];
    const settings = {
      isEnabled: vi.fn(async (_p: string, profile: string) => {
        seen.push(currentUnitClockContext(profile), configuredTextLocale(profile));
        return true;
      }),
      resolveConfig: vi.fn(async () => ({ config: {} })),
      configure: vi.fn(async () => undefined),
      clockFor: vi.fn(async () => ({ timezone: 'UTC' }) as never),
      listEnabledProfiles: vi.fn(async () => [])
    };
    const units = { profileForUnit: vi.fn(async () => 'profile-1'), profileInContext: vi.fn(async () => 'profile-1') } as unknown as UnitResolver;
    const scoped = new PluginUnitSettings(units, settings);
    await withConfiguredTextLocale('unit-1', 'pt-PT', ['en'], () =>
      withUnitClockContext({ unitId: 'unit-1', groupWid: 'g@g.us' }, () => scoped.isEnabled('p', 'unit-1')));
    expect(seen).toEqual([{ unitId: 'profile-1', groupWid: 'g@g.us', botProfileId: 'profile-1' }, { unitId: 'profile-1', locale: 'pt-PT', fallbackLocales: ['en'] }]);
    await withUnitClockContext({ unitId: 'unit-1', groupWid: 'g@g.us' }, () => scoped.clockFor('unit-1'));
    expect(settings.clockFor).toHaveBeenCalledWith('profile-1', { unitId: 'profile-1', groupWid: 'g@g.us' });
  });
});

describe('plugin scope resolver with Bot Profiles v2', () => {
  const walking = () => fakeDb({
    v2: true,
    groups: [
      { runtimeBindingId: 'mag', chatId: 'root@g.us', enrollmentStatus: enrolled, coverage: [link('a', 'walking')] },
      { runtimeBindingId: 'mag', chatId: 'g5@g.us', enrollmentStatus: enrolled, managementMode: 'MANAGE', coverage: [link('b', 'walking')] },
      { runtimeBindingId: 'mag', chatId: 'old@g.us', enrollmentStatus: EnrollmentStatus.DISCOVERED, coverage: [link('e', 'walking')] },
      { runtimeBindingId: 'giz', chatId: 'g5@g.us', enrollmentStatus: enrolled, coverage: [link('c', 'giz-profile')] },
      { runtimeBindingId: 'giz', chatId: 'root@g.us', enrollmentStatus: enrolled, standsAside: true, coverage: [link('d', 'walking')] }
    ],
    units: [{ id: 'unit-walking', rootChatId: 'root@g.us', chats: ['root@g.us', 'g5@g.us', 'old@g.us'] }]
  });

  it('resolves a group to its unit and the one profile this bot uses there', async () => {
    const db = walking();
    const mag = new PluginScopeResolver(db as never, 'acct-mag', 'mag');
    const giz = new PluginScopeResolver(db as never, 'acct-giz', 'giz');
    expect(await mag.resolveGroupScopes('g5@g.us')).toEqual([expect.objectContaining({ unitId: 'unit-walking', botProfileId: 'walking', groupWid: 'g5@g.us', managementMode: 'MANAGE' })]);
    expect(await giz.resolveGroupScopes('g5@g.us')).toEqual([expect.objectContaining({ unitId: 'unit-walking', botProfileId: 'giz-profile' })]);
    expect(await giz.resolveGroupScopes('root@g.us')).toEqual([]);
    expect(await mag.resolveGroupScopes('old@g.us')).toEqual([]);
    expect(await mag.resolveGroupLifecycleScopes('old@g.us')).toEqual([expect.objectContaining({ unitId: 'unit-walking', botProfileId: 'walking', managementMode: 'OBSERVE' })]);
  });

  it('layers no inherited scopes and treats the unit as its own member collection', async () => {
    const mag = new PluginScopeResolver(walking() as never, 'acct-mag', 'mag');
    expect(await mag.resolveEffectiveUnitIds('unit-walking')).toEqual(['unit-walking']);
    expect(await mag.memberUnitFor('unit-walking', async () => true)).toEqual({ id: 'unit-walking', name: 'Unit unit-walking' });
  });

  it('lists and covers only the unit\'s chats this bot acts in', async () => {
    const db = walking();
    const mag = new PluginScopeResolver(db as never, 'acct-mag', 'mag');
    const giz = new PluginScopeResolver(db as never, 'acct-giz', 'giz');
    expect((await mag.resolveGroupsForEffectiveScope('unit-walking')).map((scope) => scope.groupWid)).toEqual(['root@g.us', 'g5@g.us']);
    expect((await giz.resolveGroupsForEffectiveScope('unit-walking')).map((scope) => scope.groupWid)).toEqual(['g5@g.us']);
    expect(await giz.resolveScope('unit-walking')).toEqual(expect.objectContaining({ groupWid: 'g5@g.us', botProfileId: 'giz-profile' }));
    expect(await mag.coversGroup('unit-walking', undefined, 'g5@g.us')).toBe(true);
    expect(await mag.coversGroup('unit-walking', 'mag:g5@g.us')).toBe(true);
    expect(await giz.coversGroup('unit-walking', undefined, 'root@g.us')).toBe(false);
    expect(await mag.coversGroup('unrelated', undefined, 'g5@g.us')).toBe(false);
  });
});
