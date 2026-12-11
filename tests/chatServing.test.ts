import { describe, expect, it, vi } from 'vitest';

const crews = { version: 1, crews: [{ id: 'crew-1', employerBindingId: 'mag', createdAt: '', createdBy: 'op', distribution: 'synergetic',
  workers: [{ bindingId: 'giz', duties: ['standby'], addedAt: '', addedBy: 'op' }] }] };

const chatOverview = vi.fn();
const personOverview = vi.fn();
vi.mock('../src/platform/governance/units/crewChatProfiles', () => ({ crewChatOverview: (...args: unknown[]) => chatOverview(...args) }));
vi.mock('../src/platform/governance/units/crewPersonProfiles', () => ({ crewPersonOverview: (...args: unknown[]) => personOverview(...args) }));
vi.mock('../src/platform/identity/identityAddressService', () => ({ IdentityAddressService: class {
  async findByWid(wid: string) { return wid === '351910000001@s.whatsapp.net' ? { id: 'ana', wid } : null; }
} }));
const { chatServing } = await import('../src/platform/governance/units/chatServing');

const bot = (bindingId: string, name: string, standing: string, extra: Record<string, unknown> = {}) => ({ bindingId, name, standing,
  enrollmentStatus: 'ENROLLED', standsAside: false, profile: { id: 'walk', name: 'Walking club', direct: false, derived: true }, acts: true, enabledPluginIds: [], ...extra });

function db(overrides: Record<string, unknown> = {}) {
  return {
    botSetting: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) => where.key === 'runtime.crews.v1' ? { valueJson: crews } : null),
      findMany: vi.fn(async () => []) },
    runtimeBinding: {
      findMany: vi.fn(async () => [{ id: 'mag', displayName: null, account: { displayName: 'MAG' } }, { id: 'giz', displayName: 'GIZ', account: null },
        { id: 'desk', displayName: 'Helpdesk', account: null }]),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ whatsAppAccountId: `acc-${where.id}` }))
    },
    botProfile: { findUnique: vi.fn(async () => ({ whatsAppAccountId: 'acc-mag' })), findMany: vi.fn(async () => [{ id: 'walk', name: 'Walking club' }, { id: 'quiet', name: 'Quiet' }]) },
    localePreference: { findUnique: vi.fn(async ({ where }: { where: { whatsAppAccountId_subjectKind_subjectId: { subjectKind: string; whatsAppAccountId: string } } }) => {
      const key = where.whatsAppAccountId_subjectKind_subjectId;
      return key.subjectKind === 'GROUP' && key.whatsAppAccountId === 'acc-mag' ? { locale: 'pt-PT' } : key.subjectKind === 'GLOBAL' ? { locale: 'en' } : null;
    }) },
    groupRegistry: { findMany: vi.fn(async () => [
      { runtimeBindingId: 'mag', enrollmentStatus: 'ENROLLED', whatsAppDeparture: null },
      { runtimeBindingId: 'giz', enrollmentStatus: 'LEFT', whatsAppDeparture: 'REMOVED' },
      { runtimeBindingId: 'desk', enrollmentStatus: 'ENROLLED', whatsAppDeparture: null }]) },
    unitChat: { findUnique: vi.fn(async () => ({ origin: 'GOVERNOR_DERIVED', unit: { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', rootChatId: 'root@g.us' } })) },
    dismantledChat: { findMany: vi.fn(async () => []) },
    waIdentity: { findUnique: vi.fn(async () => ({ aliases: [{ wid: '1234@lid' }] })) },
    waChat: { findMany: vi.fn(async () => [{ runtimeBindingId: 'giz' }]) },
    privateChatProfile: { findMany: vi.fn(async () => [{ runtimeBindingId: 'mag' }]) },
    ...overrides
  } as never;
}

describe('chat.serving', () => {
  it('a group: every crew and solo bot in it, members nested, departures, profiles and stored languages', async () => {
    chatOverview.mockImplementation(async (_db: unknown, { bindingId }: { bindingId: string }) => bindingId === 'desk'
      ? { crewId: null, distribution: 'crewOrder', chatDistribution: null, unit: null,
        bots: [bot('desk', 'Helpdesk', 'solo', { profile: { id: 'help', name: 'Helpdesk', direct: true, derived: false } })] }
      : { crewId: 'crew-1', distribution: 'synergetic', chatDistribution: null, unit: { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', origin: 'GOVERNOR_DERIVED' },
        bots: [bot('mag', 'MAG', 'employer'), bot('giz', 'GIZ', 'worker', { enrollmentStatus: 'LEFT', acts: false, profile: null })] });
    const serving = await chatServing(db(), { chatId: 'sat@g.us', bindingId: 'mag' });
    expect(serving).toMatchObject({ chatId: 'sat@g.us', kind: 'group', unit: { id: 'u-walk', name: 'Walking club', rootChatId: 'root@g.us' } });
    expect(serving.crews.map(crew => [crew.key, crew.name, crew.solo])).toEqual([['crew-1', 'MAG + GIZ', false], ['desk', 'Helpdesk', true]]);
    const [mag, giz] = serving.crews[0]!.members;
    expect(mag).toMatchObject({ present: true, acts: true, profiles: [{ id: 'walk', source: 'community', via: 'Walking club' }], language: { code: 'pt-PT', source: 'chat' } });
    expect(giz).toMatchObject({ present: false, departure: 'removed', acts: false, profiles: [], language: { code: 'en', source: 'account' } });
    expect(serving.crews[1]!.members[0]).toMatchObject({ profiles: [{ id: 'help', source: 'direct' }] });
    // One overview per crew, asked through its employer.
    expect(chatOverview.mock.calls.map(call => (call[1] as { bindingId: string }).bindingId)).toEqual(['mag', 'desk']);
  });

  it('a community main group is a community', async () => {
    chatOverview.mockResolvedValue({ crewId: 'crew-1', distribution: 'crewOrder', chatDistribution: null, unit: null, bots: [bot('mag', 'MAG', 'employer')] });
    const serving = await chatServing(db({ groupRegistry: { findMany: vi.fn(async () => [{ runtimeBindingId: 'mag', enrollmentStatus: 'ENROLLED', whatsAppDeparture: null }]) },
      unitChat: { findUnique: vi.fn(async () => ({ origin: 'ROOT', unit: { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', rootChatId: 'root@g.us' } })) } }),
      { chatId: 'root@g.us' });
    expect(serving.kind).toBe('community');
  });

  it('a person: bots with a private chat or a private profile, their contexts and remembered choices', async () => {
    personOverview.mockResolvedValue({ chatId: '351910000001@s.whatsapp.net', identityId: 'ana', crewId: 'crew-1', bots: [
      { bindingId: 'mag', name: 'MAG', standing: 'employer', standsAside: false, privateProfiles: [],
        contexts: [{ key: 'k1', source: 'COMMUNITY', unitId: 'u-walk', botProfileId: 'walk', label: 'Walking club · Walking club' },
          { key: 'k2', source: 'PRIVATE', unitId: 'direct:person:ana', botProfileId: 'quiet', label: 'Quiet' }],
        overlaps: [{ pluginId: 'events', contexts: ['a', 'b'], choice: { label: 'Walking club · Walking club', expiresAt: '2026-12-12T00:00:00.000Z' } }] },
      { bindingId: 'giz', name: 'GIZ', standing: 'worker', standsAside: true, privateProfiles: [], contexts: [], overlaps: [] }] });
    const serving = await chatServing(db(), { chatId: '351910000001@s.whatsapp.net' });
    expect(serving).toMatchObject({ kind: 'person', identityId: 'ana' });
    expect(serving.crews).toHaveLength(1);
    const [mag, giz] = serving.crews[0]!.members;
    expect(mag).toMatchObject({ present: false, acts: true, profiles: [
      { id: 'walk', name: 'Walking club', source: 'community', via: 'Walking club' }, { id: 'quiet', name: 'Quiet', source: 'private' }],
      choices: [{ pluginId: 'events', label: 'Walking club · Walking club' }] });
    expect(giz).toMatchObject({ present: true, acts: false, standsAside: true, profiles: [] });
  });
});
