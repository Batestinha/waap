import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import { IdentityAccessService } from '../src/platform/governance/authz/accessPlanes';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import { TransportGroupNotFoundError } from '../src/platform/transport/transportErrors';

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

  it('retires an authoritatively absent enrolled group and continues the refresh', async () => {
    const groups = new GroupManager({} as never, {} as never, 'account', 'binding');
    vi.spyOn(groups, 'listGroups').mockResolvedValue({ ok: true, groups: [
      { chatId: 'retired@g.us', displayName: 'Retired' },
      { chatId: 'principal@g.us', displayName: 'Principal' }
    ] } as never);
    vi.spyOn(groups, 'syncCurrentGroupMembers')
      .mockRejectedValueOnce(new TransportGroupNotFoundError())
      .mockResolvedValueOnce(51);
    const retire = vi.spyOn(groups, 'markLeftFromAuthoritativeAbsence').mockResolvedValue(1);
    await expect(groups.syncEnrolledGroupMembers({} as never)).resolves.toEqual({
      groupCount: 2,
      participantCount: 51,
      failures: []
    });
    expect(retire).toHaveBeenCalledWith('retired@g.us');
  });

  it('supplies the live identity source when syncing group membership', async () => {
    const db = { groupRegistry: { updateMany: vi.fn(async () => ({ count: 1 })) } };
    const groups = new GroupManager(db as never, {} as never, 'account', 'binding');
    const roster = [{ wid: 'new-member@lid' }];
    const transport = { getGroupParticipants: vi.fn(async () => roster), getContactAliases: vi.fn() };
    const sync = vi.spyOn(IdentityAccessService.prototype, 'syncManagedGroupParticipants').mockResolvedValue(1);
    await groups.syncCurrentGroupMembers('principal@g.us', transport as never);
    expect(sync).toHaveBeenCalledWith('principal@g.us', roster, transport);
    expect(db.groupRegistry.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { participantSyncStatus: 'syncing', participantSyncError: null }
    }));
  });

  it('persists hidden-group visibility from the same authoritative roster snapshot', async () => {
    const observedAt = new Date('2026-10-01T12:00:00.000Z');
    const db = {
      groupRegistry: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUnique: vi.fn(async () => ({ id: 'group' }))
      },
      groupCommunityMetadata: {
        upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => create)
      }
    };
    const groups = new GroupManager(db as never, {} as never, 'account', 'binding');
    const roster = [{ wid: 'member@lid', isAdmin: false, isSuperAdmin: false }];
    const transport = {
      getGroupParticipants: vi.fn(),
      getGroupParticipantSnapshot: vi.fn(async () => ({
        participants: roster,
        providerId: 'whatsmeow',
        observedAt,
        botWid: 'bot@lid',
        metadata: {
          chatId: 'hidden@g.us', linkedParent: 'community@g.us', isCommunity: false,
          isCommunityAnnounce: false, isHidden: true, metadataKeys: ['linkedParent', 'isHidden'],
          source: 'whatsmeow.GetGroupInfo'
        }
      }))
    };
    const sync = vi.spyOn(IdentityAccessService.prototype, 'syncManagedGroupParticipants').mockResolvedValue(1);

    await groups.syncCurrentGroupMembers('hidden@g.us', transport as never);

    expect(transport.getGroupParticipants).not.toHaveBeenCalled();
    expect(db.groupCommunityMetadata.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        linkedParentChatId: 'community@g.us',
        isHidden: true,
        visibilityObservedAt: observedAt
      })
    }));
    expect(sync).toHaveBeenCalledWith('hidden@g.us', roster, transport);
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
