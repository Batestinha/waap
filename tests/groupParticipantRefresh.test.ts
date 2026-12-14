import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import { IdentityAccessService } from '../src/platform/governance/authz/accessPlanes';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import { TransportGroupNotFoundError, TransportRateLimitError } from '../src/platform/transport/transportErrors';

afterEach(() => vi.restoreAllMocks());

describe('scheduled group state refresh', () => {
  const enrolledGroup = { id: 'group', chatId: 'principal@g.us', enrollmentStatus: 'ENROLLED' };

  it('updates permissions and membership with one authoritative read', async () => {
    const db = {
      groupRegistry: { findMany: vi.fn(async () => [enrolledGroup]) },
      groupCapabilitySnapshot: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => ({}))
      }
    };
    const groups = new GroupManager(db as never, {} as never, 'account', 'binding');
    const participants = [{ wid: 'member@lid', isAdmin: false, isSuperAdmin: false }];
    const transport = {
      getGroupParticipantSnapshot: vi.fn(async () => ({ participants, capabilities: { canSend: true } })),
      getGroupCapabilities: vi.fn()
    };
    const sync = vi.spyOn(IdentityAccessService.prototype, 'syncManagedGroupParticipants').mockResolvedValue(1);
    const { signal } = new AbortController();

    await expect(groups.refreshGroupStateSnapshots(transport as never, signal)).resolves.toMatchObject({
      groupCount: 1, participantCount: 1, snapshotCount: 1, deferredGroupCount: 0, failures: []
    });
    expect(transport.getGroupParticipantSnapshot).toHaveBeenCalledTimes(1);
    expect(transport.getGroupParticipantSnapshot).toHaveBeenCalledWith(enrolledGroup.chatId, { signal });
    expect(transport.getGroupCapabilities).not.toHaveBeenCalled();
    expect(sync).toHaveBeenCalledWith(enrolledGroup.chatId, participants, transport);
    expect(db.groupCapabilitySnapshot.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ groupId: enrolledGroup.id, canSend: true })
    });
  });

  it('stops after a throttle without marking membership as failed or checking the remaining group', async () => {
    const updateMany = vi.fn();
    const db = { groupRegistry: { updateMany, findMany: vi.fn(async () => [
      enrolledGroup, { id: 'next', chatId: 'next@g.us', enrollmentStatus: 'DISCOVERED' }
    ]) } };
    const groups = new GroupManager(db as never, {} as never, 'account', 'binding');
    const retryAt = new Date('2026-11-26T03:10:36.580Z');
    const transport = {
      getGroupParticipantSnapshot: vi.fn().mockRejectedValue(new TransportRateLimitError({
        providerId: 'transport-governor', method: 'getGroupParticipantSnapshot',
        source: 'local_cooldown', outcome: 'not_attempted', retryAt
      })),
      getGroupCapabilities: vi.fn()
    };

    await expect(groups.refreshGroupStateSnapshots(transport as never, new AbortController().signal)).resolves.toMatchObject({
      groupCount: 2, participantCount: 0, snapshotCount: 0, deferredGroupCount: 2, retryAt, failures: []
    });
    expect(transport.getGroupParticipantSnapshot).toHaveBeenCalledTimes(1);
    expect(transport.getGroupCapabilities).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('keeps a group enrolled if a legacy permissions lookup fails after a successful roster read', async () => {
    const db = { groupRegistry: { findMany: vi.fn(async () => [enrolledGroup]) } };
    const groups = new GroupManager(db as never, {} as never, 'account', 'binding');
    vi.spyOn(IdentityAccessService.prototype, 'syncManagedGroupParticipants').mockResolvedValue(1);
    const retire = vi.spyOn(groups, 'markLeftFromAuthoritativeAbsence');
    const transport = {
      getGroupParticipantSnapshot: vi.fn(async () => ({ participants: [] })),
      getGroupCapabilities: vi.fn().mockRejectedValue(new TransportGroupNotFoundError())
    };

    await expect(groups.refreshGroupStateSnapshots(transport as never, new AbortController().signal)).resolves.toMatchObject({
      participantCount: 1, snapshotCount: 0, failures: [{ chatId: enrolledGroup.chatId }]
    });
    expect(retire).not.toHaveBeenCalled();
  });
});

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

  it.each([true, false])('uses the second roster as membership evidence after an early join (newcomer present: %s)', async present => {
    const groups = new GroupManager({ groupRegistry: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) } } as never, {} as never, 'account', 'binding');
    const admin = { wid: 'admin@lid', isAdmin: true, isSuperAdmin: true };
    const newcomer = { wid: 'member@lid', isAdmin: false, isSuperAdmin: false };
    const settled = present ? [admin, newcomer] : [admin];
    const transport = { getGroupParticipantSnapshot: vi.fn()
      .mockResolvedValueOnce({ participants: [admin] }).mockResolvedValueOnce({ participants: settled }) };
    vi.spyOn(IdentityAddressService.prototype, 'resolvePersistedStableIdentities').mockResolvedValue([]);
    const sync = vi.spyOn(IdentityAccessService.prototype, 'syncManagedGroupParticipants').mockResolvedValue(settled.length);
    await expect(groups.syncCurrentGroupMembers('principal@g.us', transport as never, [newcomer.wid])).resolves.toBe(settled.length);
    expect(transport.getGroupParticipantSnapshot).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledExactlyOnceWith('principal@g.us', settled, transport);
  });

  it('accepts a newcomer already present under its linked WhatsApp ID in the first roster', async () => {
    const groups = new GroupManager({ groupRegistry: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) } } as never, {} as never, 'account', 'binding');
    const roster = [{ wid: '111@lid', isAdmin: false, isSuperAdmin: false }];
    const transport = { getGroupParticipantSnapshot: vi.fn().mockResolvedValue({ participants: roster }) };
    vi.spyOn(IdentityAddressService.prototype, 'resolvePersistedStableIdentities').mockResolvedValue([
      { wid: '222@c.us', resolution: { aliases: ['111@lid', '222@c.us'] } } as never
    ]);
    vi.spyOn(IdentityAccessService.prototype, 'syncManagedGroupParticipants').mockResolvedValue(1);
    await groups.syncCurrentGroupMembers('principal@g.us', transport as never, ['222@c.us']);
    expect(transport.getGroupParticipantSnapshot).toHaveBeenCalledTimes(1);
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
      id: 'group', chatId: 'group@g.us', enrollmentStatus: 'ENROLLED', chatProfiles: [{ botProfileId: 'scope' }]
    })) }, unitChat: { findUnique: vi.fn(async () => ({ unitId: 'scope' })) }, unit: { findMany: vi.fn(async () => []) },
    identityAccessRecord: { create: vi.fn(), updateMany: vi.fn() } };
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
