import { describe, expect, it, vi } from 'vitest';
import { crewUnits } from '../src/platform/governance/units/crewUnits';
import { profileUsage } from '../src/platform/governance/units/profileUsage';

const crews = { version: 1, crews: [{ id: 'crew-1', employerBindingId: 'mag', createdAt: '', createdBy: 'op',
  workers: [{ bindingId: 'giz', duties: ['standby'], addedAt: '', addedBy: 'op' }] }] };
const link = (botProfileId: string, name: string, directlyAttached: boolean) => ({ botProfileId, directlyAttached, botProfile: { name } });
const groups = [
  { runtimeBindingId: 'mag', chatId: 'root@g.us', displayName: 'Walking club', standsAside: false, chatProfiles: [link('walk', 'Walking club', true)] },
  { runtimeBindingId: 'mag', chatId: 'g1@g.us', displayName: 'Walkers 1', standsAside: false, chatProfiles: [link('walk', 'Walking club', false)] },
  { runtimeBindingId: 'giz', chatId: 'g1@g.us', displayName: 'Walkers 1', standsAside: true, chatProfiles: [link('quiet', 'Quiet', true)] },
  { runtimeBindingId: 'mag', chatId: 'chess@g.us', displayName: 'Chess', standsAside: false, chatProfiles: [link('chess', 'Chess', true)] }
];

describe('crew units', () => {
  it('lists communities first with their main group first, each crew bot\'s profile per chat, and members once each', async () => {
    const db = {
      botSetting: { findUnique: vi.fn(async () => ({ valueJson: crews })) },
      groupRegistry: { findMany: vi.fn(async () => groups) },
      unitChat: { findMany: vi.fn(async () => [
        { chatId: 'root@g.us', origin: 'ROOT', unit: { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', rootChatId: 'root@g.us' } },
        { chatId: 'g1@g.us', origin: 'GOVERNOR_DERIVED', unit: { id: 'u-walk', kind: 'COMMUNITY', name: 'Walking club', rootChatId: 'root@g.us' } },
        { chatId: 'chess@g.us', origin: 'DIRECT', unit: { id: 'u-chess', kind: 'GROUP', name: 'Chess', rootChatId: 'chess@g.us' } }]) },
      identityAccessRecord: { findMany: vi.fn(async () => [
        { identityId: 'ana', group: { chatId: 'root@g.us' } }, { identityId: 'ana', group: { chatId: 'g1@g.us' } },
        { identityId: 'rui', group: { chatId: 'g1@g.us' } }, { identityId: 'eva', group: { chatId: 'chess@g.us' } }]) }
    };
    const result = await crewUnits(db as never, { crewId: 'crew-1' });
    expect(result.units.map((unit) => [unit.name, unit.kind, unit.members, unit.chats.map((chat) => chat.chatId)])).toEqual([
      ['Walking club', 'COMMUNITY', 2, ['root@g.us', 'g1@g.us']],
      ['Chess', 'GROUP', 1, ['chess@g.us']]
    ]);
    expect(result.units[0]!.chats[1]!.bots).toEqual([
      { bindingId: 'mag', profile: { id: 'walk', name: 'Walking club', follows: true }, acts: true },
      { bindingId: 'giz', profile: { id: 'quiet', name: 'Quiet', follows: false }, acts: false }
    ]);
    await expect(crewUnits(db as never, { crewId: 'nope' })).rejects.toThrow('Unknown crew.');
  });
});

describe('profile usage', () => {
  it('shows every bot that uses a profile, its groups and its private-only people', async () => {
    const db = {
      chatProfile: { findMany: vi.fn(async () => [
        { directlyAttached: false, inheritedFromCommunityGroupId: 'root', group: { runtimeBindingId: 'mag', chatId: 'g1@g.us', displayName: 'Walkers 1', enrollmentStatus: 'ENROLLED', standsAside: false } },
        { directlyAttached: true, inheritedFromCommunityGroupId: null, group: { runtimeBindingId: 'giz', chatId: 'g1@g.us', displayName: 'Walkers 1', enrollmentStatus: 'ENROLLED', standsAside: true } }]) },
      privateChatProfile: { groupBy: vi.fn(async () => [{ runtimeBindingId: 'giz', _count: { _all: 3 } }]) },
      runtimeBinding: { findMany: vi.fn(async () => [{ id: 'mag', displayName: null, account: { displayName: 'MAG' } }, { id: 'giz', displayName: 'GIZ', account: null }]) }
    };
    expect(await profileUsage(db as never, 'walk')).toEqual({ botProfileId: 'walk', profilesV2: false, bots: [
      { bindingId: 'giz', name: 'GIZ', crewId: 'giz', standing: 'solo', privatePeople: 3, chats: [{ chatId: 'g1@g.us', displayName: 'Walkers 1', direct: true, derived: false, acts: false }] },
      { bindingId: 'mag', name: 'MAG', crewId: 'mag', standing: 'solo', privatePeople: 0, chats: [{ chatId: 'g1@g.us', displayName: 'Walkers 1', direct: false, derived: true, acts: true }] }
    ] });
    // With the crew document and the switch: each bot's crew and standing.
    const settings = { botSetting: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) => where.key === 'runtime.crews.v1'
      ? { valueJson: { version: 1, crews: [{ id: 'crew-mag', employerBindingId: 'mag', workers: [{ bindingId: 'giz', duties: ['standby'], addedAt: '2026-12-01T00:00:00.000Z' }], createdAt: '2026-12-01T00:00:00.000Z' }] } }
      : { valueJson: { enabled: true } }) } };
    const withCrew = await profileUsage({ ...db, ...settings } as never, 'walk');
    expect(withCrew.profilesV2).toBe(true);
    expect(withCrew.bots.map((bot) => [bot.name, bot.crewId, bot.standing])).toEqual([['GIZ', 'crew-mag', 'worker'], ['MAG', 'crew-mag', 'employer']]);
  });
});
