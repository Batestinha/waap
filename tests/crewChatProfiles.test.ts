import { describe, expect, it, vi } from 'vitest';
import { crewChatOverview, setChatStandsAside } from '../src/platform/governance/units/crewChatProfiles';

const crews = { version: 1, crews: [{ id: 'crew-1', employerBindingId: 'mag', createdAt: '', createdBy: 'op', distribution: 'synergetic',
  chatDistribution: {}, workers: [{ bindingId: 'giz', duties: ['standby'], addedAt: '', addedBy: 'op' }, { bindingId: 'zed', duties: ['standby'], addedAt: '', addedBy: 'op' }] }] };

function fakeDb(input: { crews?: unknown; v2?: boolean }) {
  const groups = [
    { runtimeBindingId: 'mag', enrollmentStatus: 'ENROLLED', standsAside: false, chatProfiles: [
      { botProfileId: 'walk', directlyAttached: false, inheritedFromCommunityGroupId: 'root-mag', botProfile: { name: 'Walking club' } }] },
    { runtimeBindingId: 'giz', enrollmentStatus: 'ENROLLED', standsAside: false, chatProfiles: [
      { botProfileId: 'walk', directlyAttached: false, inheritedFromCommunityGroupId: 'root-giz', botProfile: { name: 'Walking club' } },
      { botProfileId: 'quiet', directlyAttached: true, inheritedFromCommunityGroupId: null, botProfile: { name: 'Quiet' } }] }
  ];
  return {
    crewRoster: { findUnique: async () => ({ valueJson: input.crews }) },
    botSetting: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
      where.key === 'runtime.crews.v1' ? (input.crews ? { valueJson: input.crews } : null)
        : { valueJson: { enabled: input.v2 ?? true } }) },
    runtimeBinding: { findMany: vi.fn(async () => [
      { id: 'mag', displayName: 'mag', account: { displayName: 'MAG' } }, { id: 'giz', displayName: 'GIZ bot', account: null }, { id: 'zed', displayName: null, account: null }]) },
    groupRegistry: {
      findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: { in: string[] } } }) => groups.filter((group) => where.runtimeBindingId.in.includes(group.runtimeBindingId))),
      findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { runtimeBindingId: string } } }) =>
        where.runtimeBindingId_chatId.runtimeBindingId === 'giz' ? { id: 'g-giz', standsAside: false } : null),
      update: vi.fn(async () => ({}))
    },
    unitChat: { findUnique: vi.fn(async () => ({ origin: 'GOVERNOR_DERIVED', unit: { id: 'unit-walk', kind: 'COMMUNITY', name: 'Walking club' } })) },
    pluginInstance: { findMany: vi.fn(async () => [
      { pluginId: 'official.event-manager', botProfileId: 'walk' }, { pluginId: 'official.onboarding', botProfileId: 'walk' },
      { pluginId: 'official.event-manager', botProfileId: 'quiet' }]) },
    operationalAssignment: { findMany: vi.fn(async () => []) },
    botProfile: { findMany: vi.fn(async () => []) },
    auditLog: { create: vi.fn(async () => ({})) }
  };
}

describe('crew view of a group', () => {
  it('shows every crew bot with the profile it uses there and the plugins more than one of them runs', async () => {
    const overview = await crewChatOverview(fakeDb({ crews }) as never, { bindingId: 'giz', chatId: 'g1@g.us' });
    expect(overview).toEqual(expect.objectContaining({ crewId: 'crew-1',
      unit: { id: 'unit-walk', kind: 'COMMUNITY', name: 'Walking club', origin: 'GOVERNOR_DERIVED' },
      sharedPluginIds: ['official.event-manager'] }));
    // Work is always shared synergetically: the overview no longer reports a distribution (legacy settings ignored).
    expect(overview).not.toHaveProperty('distribution');
    expect(overview).not.toHaveProperty('chatDistribution');
    expect(overview.bots).toEqual([
      expect.objectContaining({ bindingId: 'mag', name: 'MAG', standing: 'employer', acts: true,
        profile: { id: 'walk', name: 'Walking club', direct: false, derived: true }, enabledPluginIds: ['official.event-manager', 'official.onboarding'] }),
      // A direct choice wins over the community's.
      expect.objectContaining({ bindingId: 'giz', name: 'GIZ bot', standing: 'worker', acts: true,
        profile: { id: 'quiet', name: 'Quiet', direct: true, derived: false }, enabledPluginIds: ['official.event-manager'] }),
      expect.objectContaining({ bindingId: 'zed', standing: 'worker', enrollmentStatus: null, acts: false, profile: null, enabledPluginIds: [] })
    ]);
  });

  it('shows a bot without a crew as a one-bot crew', async () => {
    const overview = await crewChatOverview(fakeDb({}) as never, { bindingId: 'mag', chatId: 'g1@g.us' });
    expect(overview.crewId).toBeNull();
    expect(overview.routeOptions).toContainEqual({ kind: 'solo', id: 'mag', name: 'MAG' });
    expect(overview.bots.map((bot) => [bot.bindingId, bot.standing])).toEqual([['mag', 'solo']]);
    expect(overview.sharedPluginIds).toEqual([]);
  });

  it('lets a bot stand aside in a group it is in, and refuses one it is not in', async () => {
    const db = fakeDb({ crews });
    expect(await setChatStandsAside(db as never, { bindingId: 'giz', chatId: 'g1@g.us', standsAside: true, actor: 'op' })).toEqual({ standsAside: true });
    expect(db.groupRegistry.update).toHaveBeenCalledWith({ where: { id: 'g-giz' }, data: { standsAside: true } });
    expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'chat.profile.stood_aside' }) }));
    await expect(setChatStandsAside(db as never, { bindingId: 'zed', chatId: 'g1@g.us', standsAside: true, actor: 'op' })).rejects.toThrow('not in this group');
  });
});
