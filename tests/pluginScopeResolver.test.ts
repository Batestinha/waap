import { describe, expect, it, vi } from 'vitest';
import { PluginScopeResolver } from '../src/platform/pluginRuntime/runtime/pluginScopeResolver';

describe('PluginScopeResolver', () => {
  it('resolves member data to the unit even when two communities use the same Bot Profile', async () => {
    const unit = { findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
      where.id === 'community-A' ? { id: where.id, name: 'Community A' } : null) };
    const resolver = new PluginScopeResolver({ unit } as never, 'sender', 'binding');
    await expect(resolver.memberUnitFor('community-A', async () => true)).resolves.toEqual({ id: 'community-A', name: 'Community A' });
    await expect(resolver.memberUnitFor('shared-profile', async () => true)).rejects.toThrow('Unknown member scope');
    await expect(resolver.resolveEffectiveUnitIds('community-A')).resolves.toEqual(['community-A']);
  });

  it('uses the responsible party and specialist even with a stale chat profile', async () => {
    const group = { id: 'group', chatId: 'a@g.us', enrollmentStatus: 'ENROLLED', managementMode: 'OBSERVE',
      whatsAppDeparture: false, coverage: [{ botProfileId: 'stale', directlyAttached: true }] };
    const db = {
      groupRegistry: { findUnique: async () => group },
      unitChat: { findUnique: async () => ({ unitId: 'community' }) },
      unitAuthority: { findUnique: async () => ({ crewId: 'crew', defaultProfileId: 'default',
        specialists: [{ botId: 'b', profileId: 'special' }] }) },
      bot: { findMany: async () => [{ id: 'b', account: { runtimeBinding: { id: 'binding' } } }] }
    };
    const resolver = new PluginScopeResolver(db as never, 'sender', 'binding');
    await expect(resolver.resolveGroupScopes(group.chatId)).resolves.toMatchObject([{ botProfileId: 'special' }]);
    const outsider = new PluginScopeResolver(db as never, 'other', 'other');
    await expect(outsider.resolveGroupScopes(group.chatId)).resolves.toEqual([]);
    group.whatsAppDeparture = true;
    await expect(resolver.resolveGroupScopes(group.chatId)).resolves.toEqual([]);
  });

  it('lists only chats served by this account in the requested unit', async () => {
    const groupRegistry = { findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { chatId: string } } }) => {
      const chatId = where.runtimeBindingId_chatId.chatId;
      return { id: 'group', chatId, displayName: 'Group', enrollmentStatus: 'ENROLLED', managementMode: 'OBSERVE', standsAside: false,
        coverage: [{ botProfileId: 'shared-profile', directlyAttached: true }] };
    }) };
    const units = { chatsBotActsIn: vi.fn(async () => ['a@g.us', 'b@g.us']),
      unitForChat: vi.fn(async (wid: string) => wid === 'a@g.us' ? 'community-A' : 'community-B') };
    const resolver = new PluginScopeResolver({ groupRegistry,
      unitAuthority: { findUnique: async () => ({ soloBotId: 'b', specialists: [], defaultProfileId: 'shared-profile' }) },
      bot: { findMany: async () => [{ id: 'b', account: { runtimeBinding: { id: 'binding' } } }] } } as never, 'sender', 'binding', units as never);
    await expect(resolver.resolveGroupsForEffectiveScope('community-A')).resolves.toEqual([
      { unitId: 'community-A', botProfileId: 'shared-profile', groupId: 'group', groupWid: 'a@g.us', groupDisplayName: 'Group', managementMode: 'OBSERVE' }
    ]);
  });
});
