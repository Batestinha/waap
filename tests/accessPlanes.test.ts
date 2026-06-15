import { describe, expect, it, vi } from 'vitest';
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
      botInstance: {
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
});
