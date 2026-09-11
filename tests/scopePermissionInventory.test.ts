import { afterEach, describe, expect, it, vi } from 'vitest';
import { scopePermissionInventory } from '../src/platform/governance/permissions/scopePermissionInventory';
import { IdentityAccessService } from '../src/platform/governance/authz/accessPlanes';
import { PluginScopeResolver } from '../src/platform/pluginRuntime/runtime/pluginScopeResolver';

afterEach(() => vi.restoreAllMocks());

describe('scope permission inventory', () => {
  it('includes ungranted members and LID-only identities, independently of the contact inventory', async () => {
    vi.spyOn(PluginScopeResolver.prototype, 'resolveEffectiveScopeIds').mockResolvedValue(['scope']);
    vi.spyOn(PluginScopeResolver.prototype, 'resolveGroupsForEffectiveScope').mockResolvedValue([
      { scopeId: 'scope', groupId: 'current-group', groupWid: 'current@g.us', managementMode: 'MANAGE' },
      { scopeId: 'child', groupId: 'inherited-group', groupWid: 'inherited@g.us', managementMode: 'MANAGE' }
    ]);
    vi.spyOn(IdentityAccessService.prototype, 'currentManagedGroupMemberIdentityIdsForScope').mockResolvedValue(['member', 'no-grant']);
    const groups = [
      { id: 'current-group', displayName: 'Principal', participantSyncStatus: 'success' },
      { id: 'inherited-group', displayName: 'Inherited group', participantSyncStatus: 'failed' },
      { id: 'unrelated-group', displayName: 'Unrelated test group', participantSyncStatus: 'failed' }
    ];
    const db = {
      permissionOverride: { findMany: vi.fn(async () => [{ identityId: 'former' }]) },
      roleAssignment: { findMany: vi.fn(async () => []) },
      identityAccessRecord: { findMany: vi.fn(async () => []) },
      whatsAppSession: { findFirst: vi.fn(async () => null) },
      pluginInstance: { findMany: vi.fn(async () => [{ pluginId: 'events', enabled: true }, { pluginId: 'gallery', enabled: false }]) },
      groupRegistry: { findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] } } }) =>
        groups.filter(group => !where.id || where.id.in.includes(group.id))) },
      waIdentity: { findMany: vi.fn(async () => ['member', 'no-grant', 'former'].map(id => ({
        id, wid: `${id}@lid`, displayName: null, aliases: [], subowners: []
      }))) }
    };
    const inventory = await scopePermissionInventory(db as never, { scopeId: 'scope', whatsAppAccountId: 'account', runtimeBindingId: 'binding' });
    expect(inventory.rows.map(row => [row.identityId, row.currentManagedGroupMember])).toEqual([
      ['member', true], ['no-grant', true], ['former', false]
    ]);
    expect(inventory.rows[1]?.lid).toBe('no-grant@lid');
    expect(inventory.enabledPluginIds).toEqual(['events']);
    expect(inventory.groups.map(group => group.displayName)).toEqual(['Principal', 'Inherited group']);
    expect(inventory.groups.filter(group => group.participantSyncStatus === 'failed').map(group => group.displayName))
      .toEqual(['Inherited group']);
    expect(db.waIdentity.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['member', 'no-grant', 'former'] } }
    }));
  });
});
