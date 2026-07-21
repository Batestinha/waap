import { describe, expect, it, vi } from 'vitest';
import { EnrollmentStatus, KnownAccessPlane, KnownAccessSourceKind, ManagementMode } from '@prisma/client';
import { IdentityAccessService } from '../src/platform/governance/authz/accessPlanes';

describe('IdentityAccessService', () => {
  it('keeps scope and group filters when resolving access records', async () => {
    const findAccessRecords = vi.fn(async () => []);
    const db = {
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
    };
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
        AND: [
          { OR: [{ scopeId: 'scope-1' }, { scopeId: null }] },
          { OR: [{ groupId: 'group-1' }, { groupId: null }] }
        ]
      })
    });
  });

  it('lists enrolled managed groups for actor aliases', async () => {
    const findIdentities = vi.fn(async () => [{ id: 'identity-1' }]);
    const findAccessRecords = vi.fn(async () => [
      {
        group: {
          id: 'group-1',
          chatId: 'team@g.us',
          displayName: 'Team'
        }
      }
    ]);
    const db = {
      waIdentity: {
        findMany: findIdentities
      },
      identityAccessRecord: {
        findMany: findAccessRecords
      }
    };
    const service = new IdentityAccessService(db as never, 'bot-1', 'bot-1');

    await expect(service.managedGroupTargetsForWids(['user@lid', 'user@c.us'])).resolves.toEqual([
      {
        groupId: 'group-1',
        groupWid: 'team@g.us',
        displayName: 'Team'
      }
    ]);

    expect(findIdentities).toHaveBeenCalledWith({
      where: {
        OR: [
          { wid: { in: ['user@lid', 'user@c.us'] } },
          { aliases: { some: { wid: { in: ['user@lid', 'user@c.us'] } } } }
        ]
      },
      select: { id: true }
    });
    expect(findAccessRecords).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        runtimeBindingId: 'bot-1',
        identityId: { in: ['identity-1'] },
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
        sourceKind: KnownAccessSourceKind.ROLE_ASSIGNMENT,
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

  it('fails access writes with a clear error when the runtime binding is not configured', async () => {
    const db = createAccessWriteDb();
    const service = new IdentityAccessService(db as never, 'bot-1', '', 'session-1');

    await expect(service.rememberBotAdmin({
      wid: 'owner@c.us',
      sourceKind: KnownAccessSourceKind.OWNER
    })).rejects.toThrow('RUNTIME_BINDING_ID');
  });
});

function createAccessWriteDb() {
  return {
    waIdentity: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({
        id: 'identity-1',
        wid: 'owner@c.us',
        displayName: null,
        firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
        lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
      }))
    },
    waIdentityAlias: {
      findFirst: vi.fn(async () => null),
      upsert: vi.fn(async () => ({}))
    },
    identityAccessRecord: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({}))
    }
  };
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
    scopes: [{ scopeId: 'scope-1' }]
  };
  return {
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
    scopeGroup: {
      findMany: vi.fn(async () => [])
    }
  };
}
