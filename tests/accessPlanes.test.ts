import { describe, expect, it, vi } from 'vitest';
import { KnownAccessSourceKind } from '@prisma/client';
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
      botProfile: {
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
