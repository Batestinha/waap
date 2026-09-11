import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import { IdentityAccessService } from '../src/platform/governance/authz/accessPlanes';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';

afterEach(() => vi.restoreAllMocks());

describe('managed group participant refresh', () => {
  it('continues to Principal when an earlier group fails', async () => {
    const groups = new GroupManager({} as never, {} as never, 'account', 'binding');
    vi.spyOn(groups, 'listGroups').mockResolvedValue({ ok: true, groups: [
      { chatId: 'community@g.us', displayName: 'Community' },
      { chatId: 'principal@g.us', displayName: 'Principal' }
    ] } as never);
    const sync = vi.spyOn(groups, 'syncCurrentGroupMembers')
      .mockRejectedValueOnce(new Error('Unknown participant'))
      .mockResolvedValueOnce(51);
    const result = await groups.syncEnrolledGroupMembers({} as never);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ groupCount: 2, participantCount: 51, failures: [{ chatId: 'community@g.us' }] });
  });

  it('supplies the live identity source when syncing group membership', async () => {
    const groups = new GroupManager({} as never, {} as never, 'account', 'binding');
    const roster = [{ wid: 'new-member@lid' }];
    const transport = { getGroupParticipants: vi.fn(async () => roster), getContactAliases: vi.fn() };
    const sync = vi.spyOn(IdentityAccessService.prototype, 'syncManagedGroupParticipants').mockResolvedValue(1);
    await groups.syncCurrentGroupMembers('principal@g.us', transport as never);
    expect(sync).toHaveBeenCalledWith('principal@g.us', roster, transport);
  });

  it('binds live alias resolution and does not alter membership if any identity fails to resolve', async () => {
    const db = { groupRegistry: { findUnique: vi.fn(async () => ({
      id: 'group', enrollmentStatus: 'ENROLLED', scopes: [{ scopeId: 'scope' }]
    })) }, identityAccessRecord: { create: vi.fn(), updateMany: vi.fn() } };
    const access = new IdentityAccessService(db as never, 'account', 'binding');
    const bind = vi.spyOn(IdentityAddressService.prototype, 'bindSource');
    vi.spyOn(IdentityAddressService.prototype, 'ensureIdentity')
      .mockResolvedValueOnce({ id: 'first' } as never)
      .mockRejectedValueOnce(new Error('Alias conflict'));
    const source = { getContactAliases: vi.fn() };
    await expect(access.syncManagedGroupParticipants('group@g.us', [
      { wid: 'first@lid', isAdmin: false, isSuperAdmin: false },
      { wid: 'second@lid', isAdmin: false, isSuperAdmin: false }
    ], source))
      .rejects.toThrow('Alias conflict');
    expect(bind).toHaveBeenCalledWith(source);
    expect(db.identityAccessRecord.create).not.toHaveBeenCalled();
    expect(db.identityAccessRecord.updateMany).not.toHaveBeenCalled();
  });
});
