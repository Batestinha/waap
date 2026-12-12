import { describe, expect, it, vi } from 'vitest';
import { PluginScopeResolver } from '../src/platform/pluginRuntime/runtime/pluginScopeResolver';

describe('PluginScopeResolver', () => {
  it('resolves member data to the unit even when two communities use the same Bot Profile', async () => {
    const unit = { findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
      where.id === 'community-A' ? { id: where.id, name: 'Community A' } : null) };
    const resolver = new PluginScopeResolver({ unit } as never, 'sender', 'binding');
    await expect(resolver.memberScopeFor('community-A', async () => true)).resolves.toEqual({ id: 'community-A', name: 'Community A' });
    await expect(resolver.memberScopeFor('shared-profile', async () => true)).rejects.toThrow('Unknown member scope');
    await expect(resolver.resolveEffectiveScopeIds('community-A')).resolves.toEqual(['community-A']);
  });

  it('lists only chats served by this account in the requested unit', async () => {
    const groupRegistry = { findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { chatId: string } } }) => {
      const chatId = where.runtimeBindingId_chatId.chatId;
      return { id: 'group', chatId, displayName: 'Group', enrollmentStatus: 'ENROLLED', managementMode: 'OBSERVE', standsAside: false,
        chatProfiles: [{ botProfileId: 'shared-profile', directlyAttached: true }] };
    }) };
    const units = { chatsBotActsIn: vi.fn(async () => ['a@g.us', 'b@g.us']),
      unitForChat: vi.fn(async (wid: string) => wid === 'a@g.us' ? 'community-A' : 'community-B') };
    const resolver = new PluginScopeResolver({ groupRegistry } as never, 'sender', 'binding', units as never);
    await expect(resolver.resolveGroupsForEffectiveScope('community-A')).resolves.toEqual([
      { scopeId: 'community-A', botProfileId: 'shared-profile', groupId: 'group', groupWid: 'a@g.us', groupDisplayName: 'Group', managementMode: 'OBSERVE' }
    ]);
  });
});
