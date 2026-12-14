import { describe, expect, it, vi } from 'vitest';
import { EnrollmentStatus, KnownAccessPlane, KnownAccessSourceKind, ManagementMode } from '@prisma/client';
import { IdentityAccessService } from '../src/platform/governance/authz/accessPlanes';

describe('IdentityAccessService', () => {
  it('keeps scope and group filters when resolving access records', async () => {
    const findAccessRecords = vi.fn(async () => []);
    const db = identityTransactionDb({
      waIdentity: {
        findUnique: vi.fn(async () => ({
          id: 'identity-1',
          wid: 'user@c.us',
          displayName: null,
          firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
          lastSeenAt: new Date('2026-06-10T00:00:00.000Z'),
          subowner: null,
          aliases: []
        }))
      },
      waIdentityAlias: {
        findUnique: vi.fn(async () => null)
      },
      whatsAppAccount: {
        findFirst: vi.fn(async () => null)
      },
      roleAssignment: {
        findMany: vi.fn(async () => [])
      },
      permissionOverride: {
        findFirst: vi.fn(async () => null)
      },
      identityAccessRecord: {
        findMany: findAccessRecords
      }
    });
    const service = new IdentityAccessService(db as never);

    await service.getAccessPlanes({
      wid: 'user@c.us',
      scopeId: 'scope-1',
      groupId: 'group-1'
    });

    expect(findAccessRecords).toHaveBeenCalledWith({
      where: expect.objectContaining({
        identityId: 'identity-1',
        active: true,
        groupId: 'group-1',
        sourceKind: { in: [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER] },
        group: { is: expect.objectContaining({ enrollmentStatus: EnrollmentStatus.ENROLLED }) }
      }),
      select: { sourceKind: true }
    });
  });

  it('lists enrolled managed groups from an authoritative identity id', async () => {
    const findIdentity = vi.fn(async () => ({ id: 'identity-1' }));
    const findAccessRecords = vi.fn(async () => [
      {
        group: {
          id: 'group-1',
          chatId: 'team@g.us',
          displayName: 'Team'
        }
      }
    ]);
    const db = identityTransactionDb({
      waIdentity: {
        findUnique: findIdentity
      },
      identityAccessRecord: {
        findMany: findAccessRecords
      }
    });
    const service = new IdentityAccessService(db as never, 'bot-1', 'bot-1');

    await expect(service.managedGroupTargetsForIdentityId('identity-1')).resolves.toEqual([
      {
        groupId: 'group-1',
        groupWid: 'team@g.us',
        displayName: 'Team'
      }
    ]);

    expect(findIdentity).toHaveBeenCalledWith({
      where: { id: 'identity-1' },
      select: { id: true }
    });
    expect(findAccessRecords).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        runtimeBindingId: 'bot-1',
        identityId: 'identity-1',
        active: true
      }),
      include: expect.objectContaining({
        group: expect.objectContaining({
          select: {
            id: true,
            chatId: true,
            displayName: true
          }
        })
      })
    }));
  });

  it('requires active managed-group source records for current managed membership', async () => {
    const db = currentMembershipDb([
      {
        id: 'access-role',
        identityId: 'identity-1',
        plane: KnownAccessPlane.GROUP_MEMBER,
        sourceKind: 'ROLE_ASSIGNMENT' as KnownAccessSourceKind,
        scopeId: 'scope-1',
        groupId: 'group-1',
        active: true
      }
    ]);
    const service = new IdentityAccessService(db as never, 'bot-1', 'runtime-1');

    await expect(service.hasCurrentManagedGroupMembership({
      wid: 'user@c.us',
      scopeId: 'scope-1',
      groupId: 'group-1'
    })).resolves.toBe(false);

    db.records.push({
      id: 'access-managed',
      identityId: 'identity-1',
      plane: KnownAccessPlane.GROUP_MEMBER,
      sourceKind: KnownAccessSourceKind.MANAGED_GROUP_MEMBER,
      scopeId: 'scope-1',
      groupId: 'group-1',
      active: true
    });

    await expect(service.hasCurrentManagedGroupMembership({
      wid: 'user@c.us',
      scopeId: 'scope-1',
      groupId: 'group-1'
    })).resolves.toBe(true);
  });

  it('can resolve membership through any enrolled group in the effective scope', async () => {
    const siblingGroup = { id: 'group-sibling', chatId: 'sibling@g.us' };
    const findAccessRecords = vi.fn(async ({ where }: {
      where: { group?: { is?: { id?: string; chatId?: string } } };
    }) => {
      if (where.group?.is?.id && where.group.is.id !== siblingGroup.id) {
        return [];
      }
      if (where.group?.is?.chatId && where.group.is.chatId !== siblingGroup.chatId) {
        return [];
      }
      return [{
        id: 'access-sibling',
        identityId: 'identity-1',
        plane: KnownAccessPlane.GROUP_MEMBER,
        sourceKind: KnownAccessSourceKind.MANAGED_GROUP_MEMBER,
        scopeId: 'scope-sibling',
        groupId: siblingGroup.id,
        active: true,
        group: siblingGroup
      }];
    });
    const db = identityTransactionDb({
      waIdentity: {
        findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) =>
          where.wid === 'user@c.us' || where.id === 'identity-1'
            ? identity('identity-1', 'user@c.us')
            : null
        )
      },
      waIdentityAlias: { findUnique: vi.fn(async () => null) },
      identityAccessRecord: { findMany: findAccessRecords }
    });
    const service = new IdentityAccessService(db as never, 'bot-1', 'runtime-1');
    const effectiveGroups = vi.fn(async () => [{
      groupId: siblingGroup.id,
      groupWid: siblingGroup.chatId,
      managementMode: ManagementMode.MANAGE,
      scopeId: 'scope-community'
    }]);
    (service as unknown as {
      scopeResolver: { resolveGroupsForEffectiveScope: typeof effectiveGroups };
    }).scopeResolver.resolveGroupsForEffectiveScope = effectiveGroups;

    await expect(service.hasCurrentManagedGroupMembership({
      wid: 'user@c.us',
      scopeId: 'scope-community',
      groupId: 'group-current',
      groupWid: 'current@g.us'
    })).resolves.toBe(false);

    await expect(service.hasCurrentManagedGroupMembership({
      wid: 'user@c.us',
      scopeId: 'scope-community',
      groupId: 'group-current',
      groupWid: 'current@g.us',
      mode: 'effective_scope'
    })).resolves.toBe(true);
    expect(effectiveGroups).toHaveBeenCalledWith('scope-community');
    expect(findAccessRecords).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        group: {
          is: expect.not.objectContaining({ id: 'group-current', chatId: 'current@g.us' })
        }
      })
    }));
  });

  it('recognizes current membership only through enrolled scoped groups in this runtime', async () => {
    const findFirst = vi.fn(async () => ({ id: 'access-1' }));
    const service = new IdentityAccessService({
      identityAccessRecord: { findFirst }
    } as never, 'account-1', 'runtime-1');

    await expect(service.hasCurrentScopedGroupMembershipForIdentity(' identity-1 ')).resolves.toBe(true);
    await expect(service.hasCurrentScopedGroupMembershipForIdentity(' ')).resolves.toBe(false);

    expect(findFirst).toHaveBeenCalledOnce();
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        identityId: 'identity-1',
        active: true,
        sourceKind: {
          in: [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER]
        },
        group: {
          is: {
            runtimeBindingId: 'runtime-1',
            enrollmentStatus: EnrollmentStatus.ENROLLED,
            chatProfiles: {
              some: {}
            }
          }
        }
      },
      select: { id: true }
    });
  });

  it('records managed-group membership only for an authoritative identity id', async () => {
    const createAccessRecord = vi.fn(async () => ({}));
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          chatProfiles: [{ botProfileId: 'scope-1' }]
        }))
      },
      unitChat: { findUnique: vi.fn(async () => null) },
      unit: { findMany: vi.fn(async () => [{ id: 'scope-1' }]) },
      waIdentity: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'identity-1' ? { id: 'identity-1' } : null
        )
      },
      identityAccessRecord: {
        findFirst: vi.fn(async () => null),
        create: createAccessRecord
      }
    };
    const service = new IdentityAccessService(db as never, 'account-1', 'runtime-1');

    await service.rememberManagedGroupParticipantForIdentity({
      identityId: 'identity-1',
      chatId: 'group@g.us',
      isAdmin: true
    });

    expect(createAccessRecord).toHaveBeenCalledWith({
      data: expect.objectContaining({
        runtimeBindingId: 'runtime-1',
        identityId: 'identity-1',
        plane: KnownAccessPlane.GROUP_ADMIN,
        sourceKind: KnownAccessSourceKind.MANAGED_GROUP_ADMIN,
        groupId: 'group-1',
        scopeId: 'scope-1',
        active: true
      })
    });
    await expect(service.rememberManagedGroupParticipantForIdentity({
      identityId: 'identity-missing',
      chatId: 'group@g.us'
    })).rejects.toThrow('Authoritative identity identity-missing is unavailable.');
  });

  it('records managed-group membership under the chat\'s unit, never under a Bot Profile id (12-14)', async () => {
    // The fixture profile had its own id while its chat belongs to another unit: writing the profile id broke the
    // IdentityAccessRecord -> Unit foreign key and, uncaught, the bot's process.
    const createAccessRecord = vi.fn(async () => ({}));
    const unitFindMany = vi.fn(async () => []);
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          chatProfiles: [{ botProfileId: 'profile-own-id' }]
        }))
      },
      unitChat: { findUnique: vi.fn(async () => ({ unitId: 'unit-1' })) },
      unit: { findMany: unitFindMany },
      waIdentity: { findUnique: vi.fn(async () => ({ id: 'identity-1' })) },
      identityAccessRecord: { findFirst: vi.fn(async () => null), create: createAccessRecord }
    };
    const service = new IdentityAccessService(db as never, 'account-1', 'runtime-1');

    await service.rememberManagedGroupParticipantForIdentity({ identityId: 'identity-1', chatId: 'group@g.us' });

    expect(createAccessRecord).toHaveBeenCalledTimes(1);
    expect(createAccessRecord).toHaveBeenCalledWith({ data: expect.objectContaining({ scopeId: 'unit-1', groupId: 'group-1' }) });
    expect(unitFindMany).not.toHaveBeenCalled();
  });

  it('records no unit when neither the chat nor its Bot Profiles name one', async () => {
    const createAccessRecord = vi.fn(async () => ({}));
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'group-1',
          chatId: 'group@g.us',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          chatProfiles: [{ botProfileId: 'profile-own-id' }]
        }))
      },
      unitChat: { findUnique: vi.fn(async () => null) },
      unit: { findMany: vi.fn(async () => []) },
      waIdentity: { findUnique: vi.fn(async () => ({ id: 'identity-1' })) },
      identityAccessRecord: { findFirst: vi.fn(async () => null), create: createAccessRecord }
    };
    const service = new IdentityAccessService(db as never, 'account-1', 'runtime-1');

    await service.rememberManagedGroupParticipantForIdentity({ identityId: 'identity-1', chatId: 'group@g.us' });

    expect(createAccessRecord).toHaveBeenCalledWith({ data: expect.objectContaining({ scopeId: null, groupId: 'group-1' }) });
  });


});

function createAccessWriteDb() {
  return identityTransactionDb({
    waIdentity: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({
        id: 'identity-1',
        wid: 'owner@c.us',
        displayName: null,
        firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
        lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
      })),
      update: vi.fn(async () => undefined)
    },
    waIdentityAlias: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({}))
    },
    identityAccessRecord: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({}))
    }
  });
}

function identity(id: string, wid: string) {
  return {
    id,
    wid,
    displayName: null,
    firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
  };
}

function identityTransactionDb<T extends object>(db: T) {
  return Object.assign(db, {
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (operation: (tx: T) => Promise<unknown>) => operation(db))
  });
}

function currentMembershipDb(records: Array<{
  id: string;
  identityId: string;
  plane: KnownAccessPlane;
  sourceKind: KnownAccessSourceKind;
  scopeId: string;
  groupId: string;
  active: boolean;
}>) {
  const group = {
    id: 'group-1',
    runtimeBindingId: 'runtime-1',
    chatId: 'group@g.us',
    displayName: 'Group',
    enrollmentStatus: EnrollmentStatus.ENROLLED,
    managementMode: ManagementMode.MANAGE,
    communityMetadata: null,
    chatProfiles: [{ botProfileId: 'scope-1' }]
  };
  return identityTransactionDb({
    records,
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) =>
        where.wid === 'user@c.us' || where.id === 'identity-1'
          ? {
              id: 'identity-1',
              wid: 'user@c.us',
              displayName: null,
              firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
              lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
            }
          : null
      )
    },
    waIdentityAlias: {
      findUnique: vi.fn(async () => null)
    },
    identityAccessRecord: {
      findMany: vi.fn(async ({ where, include }: {
        where: {
          runtimeBindingId?: string;
          identityId?: string;
          active?: boolean;
          sourceKind?: { in?: KnownAccessSourceKind[] };
          group?: { is?: { id?: string; chatId?: string; enrollmentStatus?: EnrollmentStatus; runtimeBindingId?: string } };
        };
        include?: { group?: unknown };
      }) => records
        .filter((record) => record.identityId === where.identityId)
        .filter((record) => where.active === undefined || record.active === where.active)
        .filter((record) => !where.sourceKind?.in || where.sourceKind.in.includes(record.sourceKind))
        .filter(() => where.group?.is?.runtimeBindingId === undefined || where.group.is.runtimeBindingId === group.runtimeBindingId)
        .filter(() => where.group?.is?.enrollmentStatus === undefined || where.group.is.enrollmentStatus === group.enrollmentStatus)
        .filter((record) => where.group?.is?.id === undefined || where.group.is.id === record.groupId)
        .filter(() => where.group?.is?.chatId === undefined || where.group.is.chatId === group.chatId)
        .map((record) => include?.group ? { ...record, group: { id: group.id, chatId: group.chatId } } : record))
    },
    groupRegistry: {
      findUnique: vi.fn(async () => group)
    },
    chatProfile: {
      findMany: vi.fn(async () => [])
    }
  });
}
